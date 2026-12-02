const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const config = require('../config');
const {run} = require('./mediaService');
const {mediaError} = require('./mediaErrors');

// Same canvas and animated duration/size limits as the reference project.
const SIZE = 512;
const ANIMATED_LIMIT = 500 * 1024;
const STATIC_LIMIT = 100 * 1024;
const DESCRIPTION_LIMIT = 128;
const MAX_ANIMATION_SECONDS = 10;
const MAX_ANIMATION_MS = MAX_ANIMATION_SECONDS * 1000;
const MAX_ANIMATION_FPS = 24;
const frames = {
    contain: { fit:'contain', background:{r:0,g:0,b:0,alpha:0},
        filter:size => `scale=${size}:${size}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=area` },
    crop: { fit:'cover', position:'centre',
        filter:size => `crop='min(iw,ih)':'min(iw,ih)':exact=1,scale=${size}:${size}:flags=area` },
    fill: { fit:'fill', filter:size => `scale=${size}:${size}:flags=area` }
};

function stickerFrame(framing) {
    if (!Object.hasOwn(frames,framing)) throw new Error('Enquadramento de figurinha inválido.');
    return frames[framing];
}

function withDescription(webp, text) {
    const name = String(text || '').trim() || 'projetohikari.com';
    const description = Array.from(name).slice(0,DESCRIPTION_LIMIT).join('');
    const metadata = Buffer.from(JSON.stringify({
        'sticker-pack-id':'hikari-zap',
        'sticker-pack-name':description,
        'sticker-pack-publisher':'Hikari Bot',
        emojis:[]
    }),'utf8');
    // WhatsApp sticker metadata: TIFF with the JSON payload in tag 0x5741.
    const tiff = Buffer.from('49492a0008000000010041570700000000001a00000000000000','hex');
    tiff.writeUInt32LE(metadata.length,14);
    function chunk(name, data) {
        const header = Buffer.alloc(8);
        header.write(name,0,4,'ascii'); header.writeUInt32LE(data.length,4);
        return Buffer.concat([header,data,...(data.length%2 ? [Buffer.alloc(1)] : [])]);
    }
    const chunks = [];
    let extended = false;
    let alpha = false;
    for (let offset=12;offset+8<=webp.length;) {
        const name = webp.toString('ascii',offset,offset+4);
        const length = webp.readUInt32LE(offset+4);
        const end = offset+8+length+(length%2);
        if (end>webp.length) throw new Error('Figurinha WebP inválida.');
        const data = Buffer.from(webp.subarray(offset+8,offset+8+length));
        if (name==='VP8X') { data[0] |= 0x08; extended = true; }
        if (name==='ALPH' || (name==='VP8L' && data.length >= 5 && (data[4] & 0x10))) alpha = true;
        if (name!=='EXIF') chunks.push(chunk(name,data));
        offset=end;
    }
    if (!extended) {
        const data = Buffer.alloc(10);
        data[0] = 0x08 | (alpha ? 0x10 : 0);
        data.writeUIntLE(SIZE-1,4,3); data.writeUIntLE(SIZE-1,7,3);
        chunks.unshift(chunk('VP8X',data));
    }
    chunks.push(chunk('EXIF',Buffer.concat([tiff,metadata])));
    const body = Buffer.concat([Buffer.from('WEBP'),...chunks]);
    const header = Buffer.alloc(8);
    header.write('RIFF'); header.writeUInt32LE(body.length,4);
    return Buffer.concat([header,body]);
}
function validate(media, types) {
    if (!media || !types.includes(media.type)) throw new Error(types.includes('sticker')
        ? 'Responda a uma figurinha com >sticker2image.'
        : 'Envie ou cite uma imagem, GIF ou vídeo com >sticker.');
    if (!Buffer.isBuffer(media.buffer) || !media.buffer.length) throw new Error('Mídia vazia.');
    if (media.buffer.length > config.maxMediaBytes) throw new Error('Anexo acima do limite de mídia.');
}
async function toSticker(media, signal, description = '', framing = 'contain') {
    validate(media, ['image','video']);
    signal?.throwIfAborted();
    const frame = stickerFrame(framing);
    if (media.type === 'video') return encodeAnimated(media, signal, description, false, frame);
    const isGif = media.buffer.subarray(0,3).toString() === 'GIF';
    const isWebp = media.buffer.subarray(8,12).toString() === 'WEBP';
    if (isGif || isWebp) {
        const metadata = await sharp(media.buffer,{limitInputPixels:40000000}).metadata();
        if (metadata.pages > 1) {
            const sticker = await encodeImageAnimation(media.buffer,metadata,description,signal,frame);
            if (sticker) return sticker;
            if (isWebp) throw mediaError('STICKER_SIZE', 'Esse WebP animado excede o limite. Envie um trecho menor.');
            return encodeAnimated(media, signal, description, false, frame);
        }
    }
    for (const quality of [75,60,40,20]) {
        const encoded = await sharp(media.buffer, {limitInputPixels:40000000}).rotate()
            .resize(SIZE,SIZE,frame).webp({quality}).toBuffer();
        const buffer = withDescription(encoded,description);
        signal?.throwIfAborted();
        if (buffer.length <= STATIC_LIMIT) return buffer;
    }
    throw new Error('A figurinha ultrapassou 100 KB; tente outra imagem.');
}

async function encodeImageAnimation(buffer, metadata, description, signal, frame) {
    const {delay,format,pages,width,pageHeight=metadata.height} = metadata;
    if (!delay?.length || !pageHeight) return null;
    if (format === 'webp' && width === SIZE && pageHeight === SIZE &&
        delay.reduce((sum, ms) => sum + ms, 0) <= MAX_ANIMATION_MS) {
        const existing = withDescription(buffer,description);
        if (existing.length <= ANIMATED_LIMIT) return existing;
    }

    let duration = 0;
    const delays = [];
    for (const ms of delay) {
        const frameDuration = Math.min(ms,MAX_ANIMATION_MS-duration);
        delays.push(frameDuration);
        duration += frameDuration;
        if (duration >= MAX_ANIMATION_MS) break;
    }
    const frames = Math.min(pages,delays.length);
    const pixelBudget = 16_000_000;
    if (frames < 2 || frames * Math.max(width*pageHeight,SIZE*SIZE) > pixelBudget) return null;
    signal?.throwIfAborted();
    const encoded = await sharp(buffer,{pages:frames,limitInputPixels:pixelBudget})
        .resize(SIZE,SIZE,frame)
        .webp({quality:48,effort:1,delay:delays.slice(0,frames),loop:0}).toBuffer();
    signal?.throwIfAborted();
    const sticker = withDescription(encoded,description);
    return sticker.length <= ANIMATED_LIMIT ? sticker : null;
}

async function toSoundSticker(media, signal, name, framing = 'contain') {
    if (media?.type !== 'video') {
        throw mediaError('STICKER_SOUND_INPUT', 'Envie ou cite um vídeo com áudio usando >sticker_som [nome].');
    }
    validate(media, ['video']);
    return encodeAnimated(media, signal, name, true, stickerFrame(framing));
}

async function videoSeconds(input, inputOptions, signal) {
    try {
        const {stdout} = await run(config.ffprobePath, ['-v','error',...inputOptions,'-select_streams','v:0',
            '-show_entries','stream=duration:format=duration','-of','json',input], {signal,timeout:3000,maxOutput:8192});
        const {streams,format} = JSON.parse(stdout);
        const duration = Number(streams?.[0]?.duration) || Number(format?.duration);
        if (duration > 0) return Math.min(duration,MAX_ANIMATION_SECONDS);
    } catch (error) {
        if (signal?.aborted) throw error;
    }
    return null;
}

function fitAnimation(projectedBytes, duration) {
    const pressure = projectedBytes / ANIMATED_LIMIT;
    if (pressure < 1.35) return {detailSize:320,fps:22,quality:36};
    if (pressure < 2.1) return {detailSize:224,fps:20,quality:25};
    if (duration <= 7) return {detailSize:160,fps:18,quality:16};
    if (pressure < 2.9) return {detailSize:144,fps:16,quality:12};
    return {detailSize:128,fps:14,quality:7};
}

async function encodeAnimated(media, signal, description, withSound, frame) {
    signal?.throwIfAborted();
    const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
    const inputOptions = ['-protocol_whitelist','file,pipe','-format_whitelist',withSound ? formats : formats+',gif,webp_pipe'];
    const directory = fs.mkdtempSync(path.join(os.tmpdir(),'hikari-sticker-'));
    try {
        const input = path.join(directory,'input');
        await fs.promises.writeFile(input,media.buffer);

        const encode = async ({detailSize,fps,quality}, seconds, start=0, encoder='libwebp_anim') => {
            signal?.throwIfAborted();
            // Work at lower detail when needed, then restore the display size of the whole frame.
            const frameFilter = frame.filter(detailSize) + `,format=yuva420p,pad=${detailSize}:${detailSize}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
            const restoreSize = detailSize === SIZE ? '' : `,scale=${SIZE}:${SIZE}:flags=bilinear`;
            const videoFilter = `fps='if(gt(source_fps,0),min(source_fps,${fps}),${fps})',scale=w='iw*sar':h=ih,setsar=1,`
                + frameFilter + restoreSize;
            const output = path.join(directory,'sticker.webp');
            await run(config.ffmpegPath || 'ffmpeg', ['-nostdin','-hide_banner','-loglevel','error','-y',
                '-filter_threads','1',...inputOptions,'-max_pixels','16000000','-threads','1','-ss',String(start),'-i',input,
                '-t',String(seconds),'-map','0:v:0','-vf',videoFilter,'-c:v',encoder,'-compression_level','1',
                '-quality',String(quality),'-loop','0','-an',output], {signal,timeout:30000});
            return fs.promises.readFile(output);
        };

        const duration = await videoSeconds(input,inputOptions,signal);
        const fullProfile = {detailSize:SIZE,fps:MAX_ANIMATION_FPS,quality:52};
        let profile = fullProfile;
        if (duration === null || duration > 2.5) {
            const sampleSeconds = 0.8;
            const start = duration === null ? 0 : (duration-sampleSeconds)/2;
            try {
                const sample = await encode(fullProfile,sampleSeconds,start);
                const projectedBytes = sample.length * (duration ?? MAX_ANIMATION_SECONDS)/sampleSeconds;
                if (projectedBytes > ANIMATED_LIMIT) profile = fitAnimation(projectedBytes,duration ?? MAX_ANIMATION_SECONDS);
            } catch (error) {
                if (signal?.aborted || !['MEDIA_PROCESS_FAILED','MEDIA_TIMEOUT','ENOENT'].includes(error.code)) throw error;
            }
        }

        let sticker = withDescription(await encode(profile,MAX_ANIMATION_SECONDS),description);
        if (sticker.length > ANIMATED_LIMIT) {
            const estimatedDuration = duration ?? MAX_ANIMATION_SECONDS;
            const compact = estimatedDuration <= 7
                ? {detailSize:128,fps:17,quality:10}
                : {detailSize:112,fps:12,quality:7};
            profile = profile === fullProfile ? fitAnimation(sticker.length,estimatedDuration) : compact;
            sticker = withDescription(await encode(profile,MAX_ANIMATION_SECONDS),description);
        }
        if (sticker.length > ANIMATED_LIMIT) {
            throw mediaError('STICKER_SIZE', 'A figurinha passou do limite de 500 KB do WhatsApp. Tente um trecho mais curto ou simples.');
        }
        if (!withSound) return sticker;

        let animationMs = await getAnimationDuration(sticker);
        if (!animationMs) {
            // The animation encoder can collapse identical frames to a still image.
            const unmerged = withDescription(await encode(profile,MAX_ANIMATION_SECONDS,0,'libwebp'),description);
            if (unmerged.length <= ANIMATED_LIMIT) {
                sticker = unmerged;
                animationMs = await getAnimationDuration(sticker);
            }
        }
        if (!animationMs) {
            throw mediaError('STICKER_SOUND_ANIMATION', 'Use um vídeo um pouco mais longo ou com movimento para criar a figurinha com som.');
        }
        const audioPath = path.join(directory,'sound.ogg');
        const waveformPath = path.join(directory,'waveform.pcm');
        const seconds = (Math.min(animationMs,MAX_ANIMATION_MS)/1000).toFixed(3);
        const audioFilter = 'aresample=48000:async=1:first_pts=0,apad';
        try {
            await run(config.ffmpegPath || 'ffmpeg', ['-nostdin','-hide_banner','-loglevel','error','-y',...inputOptions,
                '-i',input,'-map','0:a:0','-vn','-af',audioFilter,'-t',seconds,'-ac','1','-c:a','libopus','-b:a','32k',audioPath,
                '-map','0:a:0','-vn','-af',audioFilter,'-t',seconds,'-ac','1','-ar','4000','-f','s16le',waveformPath],
                {signal,timeout:30000});
        } catch (error) {
            if (signal?.aborted || error.code === 'ENOENT' || (error.code && !['MEDIA_PROCESS_FAILED','MEDIA_NO_FILE'].includes(error.code))) throw error;
            throw mediaError('STICKER_SOUND_NO_AUDIO', 'Não consegui extrair o som. Confira se o vídeo tem uma faixa de áudio.');
        }
        const stickerAudio = await fs.promises.readFile(audioPath);
        if (!stickerAudio.subarray(0,64).includes('OpusHead')) {
            throw mediaError('STICKER_SOUND_NO_AUDIO', 'Não encontrei áudio utilizável nesse vídeo.');
        }
        const stickerAudioWaveform = audioWaveform(await fs.promises.readFile(waveformPath));
        return {sticker,stickerAudio,stickerAudioWaveform,stickerAudioSeconds:Math.max(1,Math.round(Number(seconds)))};
    } catch (error) {
        if (error.name === 'AbortError' || signal?.aborted || error.publicMessage) throw error;
        if (error.code === 'ENOENT') throw new Error('Configure o FFmpeg para criar figurinhas de GIFs e vídeos.');
        throw new Error(`Não foi possível criar a figurinha animada. ${error.message}`);
    } finally { fs.rmSync(directory,{recursive:true,force:true}); }
}
async function getAnimationDuration(sticker) {
    const {delay,pages} = await sharp(sticker,{animated:true}).metadata();
    if (!(pages > 1)) return 0;
    return delay?.reduce((total, frame) => total + frame, 0) || 0;
}

function audioWaveform(pcm) {
    const peaks = new Uint16Array(64);
    const samples = Math.floor(pcm.length/2);
    for (let i=0; i<samples; i++) {
        const bucket = Math.floor(i*peaks.length/samples);
        peaks[bucket] = Math.max(peaks[bucket],Math.abs(pcm.readInt16LE(i*2)));
    }
    const maximum = Math.max(1,...peaks);
    return Buffer.from(Array.from(peaks, peak => Math.round(100*peak/maximum)));
}

async function stickerToImage(media, signal) {
    validate(media,['sticker']);
    signal?.throwIfAborted();
    const metadata = await sharp(media.buffer,{limitInputPixels:40000000}).metadata();
    const animated = metadata.pages > 1;
    // Allow all frames the animation encoder can generate on the sticker canvas.
    const ownCanvas = metadata.width === SIZE && (metadata.pageHeight ?? metadata.height) === SIZE;
    const pixelLimit = animated && ownCanvas ? SIZE*SIZE*MAX_ANIMATION_FPS*MAX_ANIMATION_SECONDS : 40000000;
    const pipeline = sharp(media.buffer,{animated,limitInputPixels:pixelLimit})
        .flatten({background:'#ffffff'});
    const buffer = await (animated ? pipeline.gif({loop:0,effort:2,keepDuplicateFrames:true}) : pipeline.png()).toBuffer();
    signal?.throwIfAborted();
    if (buffer.length > config.maxMediaBytes) throw new Error('Imagem acima do limite de envio.');
    return buffer;
}
module.exports = {toSticker,toSoundSticker,stickerToImage};

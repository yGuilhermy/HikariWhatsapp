const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
function findExecutable(command) {
    if(!command) return false;
    const extensions=process.platform==='win32'?['',...(process.env.PATHEXT||'.EXE;.CMD;.BAT').split(';')]:[''];
    const dirs=path.isAbsolute(command)||/[\\/]/.test(command)?['']:(process.env.PATH||'').split(path.delimiter);
    return dirs.some(dir=>extensions.some(ext=>{
        const file=dir?path.join(dir,command+ext):path.resolve(command+ext);
        try { fs.accessSync(file,process.platform==='win32'?fs.constants.F_OK:fs.constants.X_OK);return fs.statSync(file).isFile(); } catch { return false; }
    }));
}
function validateConfiguration(config) {
    const errors=[],warnings=[];
    if(!['awesomeapi','frankfurter'].includes(config.currencyProvider || 'awesomeapi'))errors.push('CURRENCY_PROVIDER: use awesomeapi ou frankfurter.');
    const number=(name,min,max,integer=false)=>{
        const raw=process.env[name];if(raw===undefined||!raw.trim())return;
        const value=Number(raw);
        if(!Number.isFinite(value)||value<min||value>max||(integer&&!Number.isInteger(value))) errors.push(`${name}: informe ${integer?'um inteiro':'um número'} entre ${min} e ${max}.`);
    };
    for(const name of ['SAVE_HISTORY','LOCAL_LLM_ENABLED','WHATSAPP_NOTIFY_OWNER','WHATSAPP_NOTIFY_OWNER_ERRORS','WHATSAPP_VISION_ENABLED','WHATSAPP_SOUND_STICKERS','WHATSAPP_SUPERVISED_ONLY','GROQ_CHAT_ENABLED','ALLOW_PUBLIC_POLLINATIONS'])if(process.env[name]&&!['true','false'].includes(process.env[name])) errors.push(`${name}: use true ou false.`);
    for(const [name,min,max,int] of [['WHATSAPP_MAX_MEDIA_MB',1,64,true],['LLM_TIMEOUT_MS',5000,120000,true],['VOICE_SPEED',0.5,2,false],['VOICE_TEMPERATURE',0,2,false],['VOICE_MAX_CHARS',1,5000,true]])number(name,min,max,int);
    for(const [name,min,max] of [['QUEUE_CONCURRENCY',1,4],['QUEUE_MAX_PENDING',1,100],['QUEUE_MAX_PER_CHAT',1,10],['QUEUE_WAIT_TIMEOUT_MS',1000,900000],['QUEUE_TASK_TIMEOUT_MS',5000,600000],['LLM_ATTEMPT_TIMEOUT_MS',1000,30000],['LLM_COMPLETION_BUDGET_MS',5000,120000],['LLM_AGENT_BUDGET_MS',10000,300000],['LLM_MAX_ATTEMPTS',1,20],['LLM_MAX_PROVIDER_ATTEMPTS',1,5],['LLM_MAX_OUTPUT_TOKENS',256,8192]])number(name,min,max,true);
    number('WHATSAPP_FEEDBACK_DAILY_LIMIT',0,25,true);
    if(config.llmAttemptTimeout>config.llmCompletionBudget)errors.push('LLM_ATTEMPT_TIMEOUT_MS deve caber em LLM_COMPLETION_BUDGET_MS.');
    if(config.llmCompletionBudget>config.llmAgentBudget)errors.push('LLM_COMPLETION_BUDGET_MS deve caber em LLM_AGENT_BUDGET_MS.');
    if(config.llmAgentBudget>config.queueTaskTimeout)errors.push('LLM_AGENT_BUDGET_MS deve caber em QUEUE_TASK_TIMEOUT_MS.');
    if(!config.aiProviderOrder?.length)errors.push('AI_PROVIDER_ORDER deve conter ao menos um provedor.');
    for(const family of config.aiProviderOrder||[])if(!['local','gemini','groq','huggingface','pollinations'].includes(family))errors.push('AI_PROVIDER_ORDER contém um provedor desconhecido.');
    for(const name of ['GEMINI_MODELS','GROQ_MODELS','HF_MODELS'])if(process.env[name]&&!process.env[name].split(',').every(model=>/^[a-zA-Z0-9_.:/-]+$/.test(model.trim())))errors.push(`${name}: use IDs de modelos separados por vírgulas.`);
    if(process.env.LOG_EFFORT&&!['0','1','2'].includes(process.env.LOG_EFFORT.trim()))errors.push('LOG_EFFORT: use 0, 1 ou 2.');
    for(const name of ['GEMINI_URL','HF_API_URL','LOCAL_LLM_URL','MODAL_TTS_ENDPOINT','HF_TTS_ENDPOINT','POLLINATIONS_TEXT_URL','OPENAI_STT_URL','HF_STT_URL','LOCAL_STT_URL']) {
        if(!process.env[name])continue;
        try { const url=new URL(process.env[name]);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error(); }
        catch { errors.push(`${name}: informe uma URL HTTP ou HTTPS válida, sem credenciais embutidas.`); }
    }
    for(const part of (process.env.WHATSAPP_OWNER_NUMBERS||'').split(',').filter(x=>x.trim()))if(!/^\d{8,15}$/.test(part.replace(/[+()\s-]/g,'')))errors.push('WHATSAPP_OWNER_NUMBERS: use números completos com DDI e DDD; nomes e LIDs não concedem privilégios.');
    const ownerJids = (process.env.WHATSAPP_OWNER_JIDS || '').split(',').map(value => value.trim()).filter(Boolean);
    if (ownerJids.some(id => !/^\d+@(s\.whatsapp\.net|lid)$/.test(id))) {
        errors.push('WHATSAPP_OWNER_JIDS: informe os identificadores PN ou LID completos, separados por vírgulas.');
    }
    if (!config.ownerNumbers.length && !config.ownerJids?.length) {
        warnings.push('Proprietário não configurado; comandos exclusivos do dono indisponíveis. O placeholder não concede acesso.');
    }
    for(const [name,directory] of [['WHATSAPP_AUTH_DIR',config.authDir],['WHATSAPP_DATA_DIR',config.dataDir]]) {
        try { if(directory===path.parse(directory).root||fs.existsSync(directory)&&(!fs.lstatSync(directory).isDirectory()||fs.lstatSync(directory).isSymbolicLink()))errors.push(`${name}: escolha uma pasta própria, sem links simbólicos.`); }
        catch { errors.push(`${name}: pasta inacessível.`); }
    }
    if(config.authDir===config.dataDir)errors.push('WHATSAPP_AUTH_DIR e WHATSAPP_DATA_DIR devem ser pastas diferentes.');
    if(config.ytdlpCookiesPath&&!fs.existsSync(config.ytdlpCookiesPath))warnings.push('YTDLP_COOKIES_PATH não existe; downloads serão tentados sem cookies.');
    const ffmpeg = findExecutable(config.ffmpegPath);
    const ffprobe = findExecutable(config.ffprobePath || 'ffprobe');
    const ytdlp = findExecutable(config.ytdlpPath);
    const python = findExecutable(config.pythonPath);
    const deezerModules = python && Boolean(process.env.DEEZER_ARL) && spawnSync(config.pythonPath, [
        '-c', 'import deezer; import deemix'
    ], { timeout: 5000, stdio: 'ignore', windowsHide: true }).status === 0;
    const capabilities = {
        download: ffmpeg && ffprobe && ytdlp,
        voice: ffmpeg && Boolean(config.hfTtsEndpoint || config.modalTtsEndpoint),
        transcription: ffmpeg && Boolean(config.geminiApiKeys.length || config.hfToken || process.env.GROQ_API_KEY || process.env.WITAI_TOKEN || process.env.OPENAI_STT_KEY || process.env.HF_STT_URL || process.env.LOCAL_STT_URL),
        deezer: Boolean(deezerModules && ffprobe)
    };
    if (!ffmpeg) warnings.push('FFMPEG_PATH não encontrado: conversão de mídia indisponível.');
    if (!ffprobe) warnings.push('FFprobe não encontrado: validação de mídia indisponível.');
    if (!ytdlp) warnings.push('YTDLP_PATH não encontrado: downloads de links indisponíveis.');
    if (!python) warnings.push('PYTHON_PATH não encontrado: download Deezer indisponível.');
    else if (process.env.DEEZER_ARL && !deezerModules) warnings.push('Instale deezer-py e deemix no interpretador configurado em PYTHON_PATH.');
    if(!capabilities.voice)warnings.push('Voz indisponível: configure um endpoint TTS e FFmpeg.');
    if(!capabilities.transcription)warnings.push('Transcrição indisponível: configure um provedor STT e FFmpeg.');
    if(!capabilities.deezer)warnings.push('Download Deezer indisponível: configure DEEZER_ARL e Python.');
    if(!config.localLlmEnabled&&!config.geminiApiKeys.length&&!config.hfToken&&!process.env.POLLINATIONS_API_KEY&&!(process.env.GROQ_CHAT_ENABLED==='true'&&process.env.GROQ_CHAT_API_KEY))warnings.push('IA sem credenciais configuradas; configure um dos provedores antes de conversar.');
    return {errors:[...new Set(errors)],warnings:[...new Set(warnings)],capabilities};
}
module.exports={validateConfiguration,findExecutable};

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const config = require('../../src/config');
const {executeAgentLoop} = require('../../src/handlers/llmHandler');
const {createRouter} = require('../../src/whatsapp/router');

test('perguntas sobre recursos recebem o prefixo real e os comandos disponíveis no prompt', async t => {
    const settings = {
        prefix:'!', localLlmEnabled:true, visionEnabled:false,
        soundStickersEnabled:false, capabilities:{download:true,transcription:true,voice:false,deezer:false}
    };
    const saved = Object.fromEntries(Object.keys(settings).map(key=>[key,config[key]]));
    Object.assign(config,settings);
    t.after(()=>Object.assign(config,saved));
    let prompt;
    t.mock.method(axios,'post',async (_,body) => {
        prompt = body.messages.find(entry=>entry.role==='system' && entry.content.includes('[Capacidades e comandos]')).content.split('[Capacidades e comandos]').at(-1);
        return {data:{choices:[{message:{content:'Sim. Responda ao áudio com !transcrever.'}}]}};
    });
    const ctx = {currentRequest:'Você transcreve áudio?',history:[],chatId:'test'};
    const result=await executeAgentLoop(ctx.currentRequest,ctx,async()=>assert.fail('Consulta de capacidade não deve chamar ferramentas.'));
    assert.match(result,/!transcrever/);
    assert.match(prompt,/Reserve as ferramentas para pedidos de execução/);
    assert.match(prompt,/!transcrever com áudio anexado ou citado/);
    assert.match(prompt,/!baixar_video <link>/);
    assert.match(prompt,/!ajuda/);
    assert.doesNotMatch(prompt,/!sticker_som|!falar|!musica|analisar imagens:/);
    assert.doesNotMatch(prompt,/!(pausar|retomar|fila|limpar|telemetria)\b/);
    assert.match(prompt,/YouTube .*Instagram, TikTok e X/);
});

test('pergunta sobre figurinha com vídeo anexado explica o comando sem abrir a mídia ou iniciar uma ferramenta', async t => {
    const saved = {localLlmEnabled:config.localLlmEnabled,soundStickersEnabled:config.soundStickersEnabled,capabilities:config.capabilities};
    Object.assign(config,{localLlmEnabled:true,soundStickersEnabled:true,capabilities:{download:true}});
    t.after(()=>Object.assign(config,saved));
    const sent = [];
    const react = [];
    t.mock.method(axios,'post',async (_,body) => {
        const system = body.messages.filter(entry=>entry.role==='system').map(entry=>entry.content);
        assert.equal(system.filter(entry=>entry.includes('[Capacidades e comandos]')).length,1);
        assert.doesNotMatch(system.join('\n'),/>pausar|>retomar|>limpar/);
        assert.match(system.join('\n'),/>sticker_som_crop.*>sticker_som_fill/);
        assert.match(system.join('\n'),/>sticker_crop.*>sticker_fill/);
        assert.match(system.join('\n'),/pergunta educada com ação e alvo já definidos/);
        assert.match(body.messages.at(-1).content,/Mídia disponível no pedido: vídeo ou GIF/);
        return {data:{choices:[{message:{content:'Anexe o vídeo e use >sticker_som_crop para recortar e manter o áudio.'}}]}};
    });
    const router = createRouter({
        store:{seen:()=>false,history:()=>[],addHistory:()=>{}},
        executeTool:async()=>assert.fail('O roteador não deve executar ferramenta sem chamada do modelo.')
    });
    await router.handle({
        id:'sticker-help',chatId:'123@g.us',senderId:'5511999999999@s.whatsapp.net',senderName:'Teste',
        isGroup:true,mediaType:'video',hasMedia:true,text:'Hik, como é que eu posso fazer uma figurinha com som e recorte com esse vídeo?',
        getMedia:async()=>assert.fail('Perguntas sobre o procedimento não precisam baixar a mídia.'),
        send:async payload=>sent.push(payload),react:async emoji=>react.push(emoji)
    });
    assert.deepEqual(sent,[{text:'Anexe o vídeo e use >sticker_som_crop para recortar e manter o áudio.'}]);
    assert.deepEqual(react,[]);
});

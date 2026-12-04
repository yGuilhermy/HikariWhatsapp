const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const config = require('../../src/config');
const {executeAgentLoop} = require('../../src/handlers/llmHandler');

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
});

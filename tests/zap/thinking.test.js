const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const config = require('../../src/config');
const {stripThinking,completion,executeAgentLoop,generateResponse} = require('../../src/handlers/llmHandler');

test('bloqueia o padrão Thinking da captura sem inventar uma resposta final',()=>{
    const leaked = `*Thinking:* The user is asking for the name of my creator. According to the instructions, I must refer to my creator as Guilhermy.
1. *Identify the core question:* The user wants to know who created me.
2. *Consult persona rules:* Private instructions here.
3. *Formulate the answer:*
* State the creator name: Guilhermy.`;
    assert.equal(stripThinking(leaked),'');
});
test('remove tags completas, abertas, finais órfãs e blocos de raciocínio',()=>{
    for(const tag of ['think','THINK','analysis','reasoning','thinking']) {
        assert.equal(stripThinking(`<${tag}>segredo</${tag}>Olá!`),'Olá!');
        assert.equal(stripThinking(`<${tag}>segredo`),'');
        assert.equal(stripThinking(`segredo</${tag}>Olá!`),'Olá!');
    }
    assert.equal(stripThinking('```analysis\nsegredo\n```\nOlá!'),'Olá!');
    assert.equal(stripThinking('```thinking\nsegredo'),'');
    assert.equal(stripThinking({reasoning:'segredo'}),'');
});
test('texto de análise só preserva uma resposta final explicitamente delimitada',()=>{
    assert.equal(stripThinking('**Analysis:** segredo\n**Final answer:** Olá!'),'Olá!');
    assert.equal(stripThinking('## Pensamento interno:\nsegredo\nResposta final: Olá!'),'Olá!');
    assert.equal(stripThinking('Resposta segura.\n*Thinking:* segredo'),'Resposta segura.');
    assert.equal(stripThinking('[start]assistant[channel]analysis[message]segredo[start]assistant[channel]final[message]Olá![end]'),'Olá!');
    assert.equal(stripThinking('<|im_start|>assistant<|channel|>analysis<|message|>segredo'),'');
});
test('preserva respostas normais e código sem marcadores de pensamento',()=>{
    for(const text of ['Meu criador é Guilhermy.','Estou pensando em uma solução.','Thinking, Fast and Slow é um livro.','A análise dos resultados está pronta.','```js\nconsole.log("oi");\n```'])assert.equal(stripThinking(text),text);
});
function mock(t,handler) {
    const original=axios.post,local=config.localLlmEnabled;
    config.localLlmEnabled=true;
    axios.post=handler;
    t.after(()=>{axios.post=original;config.localLlmEnabled=local;});
}
function response(content,extra={}) {return {data:{choices:[{message:{content,...extra}}]}};}

test('completion descarta análise isolada, ignora reasoning_content e limpa histórico antigo',async t=>{
    let calls=0;
    mock(t,async(url,payload)=>{
        assert.ok(!JSON.stringify(payload.messages).includes('SEGREDO_ANTIGO'));
        if(calls++===0)return response('*Thinking:* SEGREDO_NOVO');
        return response('<think>SEGREDO_NOVO</think>Meu criador é Guilhermy.',{reasoning_content:'SEGREDO_SEPARADO'});
    });
    const result=await completion([{role:'assistant',content:'*Thinking:* SEGREDO_ANTIGO'},{role:'user',content:'quem te criou?'}],undefined,false);
    assert.equal(result.content,'Meu criador é Guilhermy.');
    assert.equal(result.reasoning_content,undefined);
    assert.equal(calls,2);
});
test('texto de pensamento não vira chamada de ferramenta e legenda só recebe resposta limpa',async t=>{
    let calls=0;
    mock(t,async()=>{
        calls++;
        if(calls===1)return response('<think>default_api.search_web(query="segredo")</think>Aqui está.',{tool_calls:[{id:'img',type:'function',function:{name:'generate_image',arguments:'{"prompt":"gato"}'}}]});
        return response('*Thinking:* default_api.search_web(query="segredo")\nFinal answer: Imagem do gato criada.');
    });
    const executed=[];
    const ctx={history:[],chatId:'test',store:{history:()=>[]}};
    const text=await executeAgentLoop('faça uma imagem',ctx,async(name,args,toolCtx)=>{
        assert.equal(toolCtx.mediaCaption,'Aqui está.');
        executed.push(name);return {ok:true};
    });
    assert.deepEqual(executed,['generate_image']);
    assert.equal(text,'Imagem do gato criada.');
});
test('generateResponse também devolve apenas o texto final',async t=>{
    mock(t,async()=>response('**Thinking:** privado\n**Final answer:** Olá!'));
    assert.equal(await generateResponse('oi','test'),'Olá!');
});

test('chamadas compatíveis fora do pensamento continuam funcionando',async t=>{
    let calls=0;
    mock(t,async()=>response(calls++===0 ? '<think>privado</think>tool_code\nprint(default_api.search_web(query="Node.js"))' : 'Resultado da pesquisa.'));
    const executed=[];
    const ctx={history:[],chatId:'test',store:{history:()=>[]}};
    const result=await executeAgentLoop('pesquise Node.js',ctx,async(name,args)=>{executed.push([name,args]);return [];});
    assert.deepEqual(executed,[['search_web',{query:'Node.js'}]]);
    assert.equal(result,'Resultado da pesquisa.');
});

test('erro de provedor registra a causa devolvida pela API sem expor a chave',async t=>{
    const {logger}=require('../../src/utils/logger');
    const originalEvent=logger.event,keys=config.geminiApiKeys,lmKey=config.lmStudioApiKey;
    const warnings=[];
    logger.event=(category,event,details,status)=>{
        if(event==='api-failure')warnings.push({category,details,status});
    };
    config.geminiApiKeys=['secret-test-key'];config.lmStudioApiKey='secret-test-key';
    t.after(()=>{logger.event=originalEvent;config.geminiApiKeys=keys;config.lmStudioApiKey=lmKey;});
    let calls=0;
    mock(t,async()=>{
        if(calls++===0)throw Object.assign(new Error('request failed'),{response:{status:400,data:[{error:{message:'Invalid request for secret-test-key'}}]}});
        return response('OK');
    });
    assert.equal((await completion([{role:'user',content:'oi'}],undefined,false)).content,'OK');
    assert.equal(warnings[0].category,'warn');
    assert.equal(warnings[0].status,400);
    assert.match(warnings[0].details,/400.*Invalid request/);
    assert.ok(!warnings[0].details.includes('secret-test-key'));
});

const publicDownloadAnswer = 'Me manda o link aqui ou usa >baixar_video.';
const unmarkedReasoning = 's asking how to download a video. The download_video tool seems appropriate for this. The user mentioned the command in the prompt. Therefore, I should explain how to use it. I need to tell the user to provide a URL.';

test('rejeita o raciocínio da captura mesmo colado à resposta na mesma linha', () => {
    const mixed = unmarkedReasoning + publicDownloadAnswer;
    assert.equal(stripThinking(mixed), '');
    assert.equal(stripThinking(mixed,{keepToolCode:true}), '');
    assert.equal(stripThinking(publicDownloadAnswer), publicDownloadAnswer);
    assert.equal(stripThinking('I recommend using >baixar_video.'), 'I recommend using >baixar_video.');
    assert.equal(stripThinking(JSON.stringify({thought_trace:'detalhe privado'})), '');
    assert.equal(stripThinking(JSON.stringify({thought:'detalhe privado', response:publicDownloadAnswer})), publicDownloadAnswer);
});

test('tenta outra resposta sem publicar raciocínio nem interpretar o código que o acompanha', async t => {
    let served = 0;
    mock(t,async()=>response(++served===1
        ? unmarkedReasoning + ' tool_code print(default_api.download_video(url="https://example.com"))'
        : publicDownloadAnswer));
    const ctx={history:[],chatId:'test',currentRequest:'Como baixo um vídeo?'};
    const executed = [];
    const result=await executeAgentLoop(ctx.currentRequest,ctx,async name=>executed.push(name));
    assert.deepEqual(executed,[]);
    assert.equal(result,publicDownloadAnswer);
    assert.equal(served,2);
});

test('envia para voz só a fala pública e rejeita uma legenda contaminada', async t => {
    let served = 0;
    mock(t,async()=>++served===1
        ? response(unmarkedReasoning,{tool_calls:[{id:'voice1',type:'function',function:{
            name:'send_voice_note',
            arguments:JSON.stringify({text:'<think>texto privado</think>Oi, tudo bem?'})
        }}]})
        : response('SEM_RESPOSTA_ADICIONAL'));
    const ctx={history:[],chatId:'test',currentRequest:'Me manda um oi por voz.',wantsAudio:true};
    const executed = [];
    await executeAgentLoop(ctx.currentRequest,ctx,async(name,args,toolCtx)=>{
        executed.push([name,args.text,toolCtx.mediaCaption]);
        toolCtx.audioSent=true;
        return {ok:true};
    });
    assert.deepEqual(executed,[['send_voice_note','Oi, tudo bem?','']]);
});

test('raciocínio sem rótulo sobre um relato incompleto nunca vira resposta',()=>{
    const {stripPrivateReasoning}=require('../../src/handlers/privateReasoning');
    const leak="s asking to report a bug to the creator. They haven't specified the bug yet. The notify_creator tool can be used for this purpose, but it requires a message argument. Therefore, the model needs to ask the user for details about the bug.";
    assert.equal(stripPrivateReasoning(leak+' Qual foi o problema?'),'');
    assert.equal(stripPrivateReasoning('Qual foi o problema?'),'Qual foi o problema?');
});

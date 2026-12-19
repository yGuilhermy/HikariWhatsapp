const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { createErrorReporter,formatOwnerAlert } = require('../../src/utils/errorReporter');
const root = path.resolve(__dirname,'../..');

function temporary(t) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(),'zap-error-'));
    t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
    return folder;
}

test('preserva o erro local quando o envio falha e limita as notificações',async t => {
    const directory = temporary(t);
    const failures = [], alerts = [];
    let date = 1700000000000;
    const reporter = createErrorReporter({root,directory,now:()=>date,onFailure:kind=>failures.push(kind)});
    const remove = reporter.setNotifier(record=>{ alerts.push(record); throw Error('falha da DM'); });
    const error = Object.assign(new Error('Falha ao consultar modelo 5511999991234 https://example.com/?secret=test token=private-chat-token-123'),{code:'AI_UNAVAILABLE'});
    error.response = {status:503,data:{error:{message:'Modelo temporariamente indisponível',code:'MODEL_DOWN'},prompt:'prompt privado'}};
    error.stack += '\n    at complete ('+path.join(root,'src/services/aiProviders.js')+':180:4)';
    const details={category:'ERROR',event:'request-failure',args:['Consulta de IA',error],status:503};
    const first = reporter.capture(details);
    reporter.capture(details);
    await wait(0);
    assert.deepEqual(failures,['notification']);
    assert.equal(alerts.length,1);
    assert.equal(first.id,alerts[0].id);
    date += 60000;
    const next = reporter.capture(details);
    await wait(0);
    assert.equal(alerts.length,2);
    assert.notEqual(first.id,next.id);
    remove();
    date += 60000;
    reporter.capture(details);
    await wait(0);
    assert.equal(alerts.length,2);

    const file = fs.readFileSync(path.join(directory,'log-err-00.log'),'utf8');
    assert.equal(file.trim().split('\n').length,4);
    assert.match(file,/AI_UNAVAILABLE|src\/services\/aiProviders\.js/);
    assert.match(file,/Falha ao consultar modelo/);
    assert.match(formatOwnerAlert(alerts[0]),/Modelo temporariamente indisponível/);
    assert.doesNotMatch(file,/private-chat-token|prompt privado|5511999991234|example\.com|secret=test/);
    const text = formatOwnerAlert(alerts[0]);
    assert.match(text,/Erro no HikariZap/);
    assert.match(text,/AI_UNAVAILABLE/);
    assert.match(text,/HTTP 503/);
    assert.match(text,/Origem: src\/services\/aiProviders\.js:180:4/);
    assert.doesNotMatch(text,/5511999991234|private-chat-token/);
});

test('rotaciona o erro mais recente e mantém a quantidade e tamanho de arquivos limitados',t => {
    const directory = temporary(t);
    const reporter = createErrorReporter({root,directory,maxBytes:750,files:3});
    const records = [];
    for (let index=0;index<20;index++) {
        records.push(reporter.capture({category:'ERROR',event:'receive-failure',args:[]}));
    }
    const names=fs.readdirSync(directory).sort();
    assert.deepEqual(names,['log-err-00.log','log-err-01.log','log-err-02.log']);
    for (const file of names) {
        const stat=fs.statSync(path.join(directory,file));
        assert.ok(stat.size<=750);
        if (process.platform!=='win32') assert.equal(stat.mode & 0o777,0o600);
    }
    const newest=fs.readFileSync(path.join(directory,names[0]),'utf8');
    assert.match(newest,new RegExp(records.at(-1).id));
    assert.doesNotMatch(newest,new RegExp(records[0].id));
});

test('LOG_EFFORT=0 mantém apenas eventos de erro no arquivo local',t => {
    const directory = temporary(t);
    const child=spawnSync(process.execPath,['-e',[
        "const {logger}=require('./src/utils/logger');",
        "logger.system('system-private');",
        "logger.warn('warn-private');",
        "logger.event('error','request-failure',Object.assign(Error('Falha DNS token=opaque-private'),{code:'ENOTFOUND'}));"
    ].join('\n')],{cwd:root,env:{...process.env,LOG_EFFORT:'0',ERROR_LOG_DIR:directory},encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);
    const raw=fs.readFileSync(path.join(directory,'log-err-00.log'),'utf8');
    assert.doesNotMatch(raw,/opaque-private|system-private|warn-private/);
    const record=JSON.parse(raw);
    assert.equal(record.code,'ENOTFOUND');
    assert.equal(record.event,'request-failure');
});

test('o socket envia o alerta somente ao primeiro dono e preserva dados privados',async t => {
    const dir = temporary(t);
    process.env.ERROR_LOG_DIR = path.join(dir,'logs');
    const config = require('../../src/config');
    const { logger } = require('../../src/utils/logger');
    const { start } = require('../../src/whatsapp/client');
    Object.assign(config,{
        authDir:path.join(dir,'auth'),dataDir:path.join(dir,'data'),
        notifyOwnerOnConnect:false,notifyOwnerErrors:true,
        ownerNumbers:['5511000001111','5511000002222'],ownerJids:['445566@lid']
    });
    const sends=[];
    const ev=new EventEmitter(),ws=new EventEmitter();
    const actual=await import('baileys');
    const baileys = {
        ...actual, fetchLatestWaWebVersion:async()=>({isLatest:false}),
        default:()=>({
            ev,ws,user:{id:'5511000055667@s.whatsapp.net'},
            sendMessage:async(jid,payload)=>{sends.push({jid,payload});return {};},
            end:()=>ev.emit('connection.update',{connection:'close'})
        })
    };
    const session=await start({baileys,choosePairing:async()=>({method:'qr'})});
    try {
        ev.emit('connection.update',{connection:'open'});
        logger.event('error','request-failure',Object.assign(Error('Timeout ao preparar mídia para 5511999887766'),{code:'MEDIA_TIMEOUT'}));
        for (let i=0;i<50 && !sends.length;i++) await wait(10);
        assert.equal(sends.length,1);
        assert.equal(sends[0].jid,'5511000001111@s.whatsapp.net');
        assert.match(sends[0].payload.text,/MEDIA_TIMEOUT/);
        assert.match(sends[0].payload.text,/Timeout ao preparar mídia/);
        assert.doesNotMatch(sends[0].payload.text,/5511999887766/);
        const record=JSON.parse(fs.readFileSync(path.join(dir,'logs','log-err-00.log'),'utf8'));
        assert.ok(sends[0].payload.text.includes(record.id));
    } finally {
        await session.stop();
        delete process.env.ERROR_LOG_DIR;
    }
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {EventEmitter} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');
const {runLogin,selectPairing,disconnectAction} = require('../../src/whatsapp/login');
const {resetLocalSession} = require('../../src/whatsapp/authState');
const {acquireSessionLock} = require('../../src/whatsapp/runtime');
const {start} = require('../../src/whatsapp/client');
const config = require('../../src/config');

test('menu escolhe QR ou código, valida DDI e permite cancelar',async () => {
    const input = (...answers) => async () => answers.shift();
    assert.deepEqual(await selectPairing(input('1')),{method:'qr'});
    assert.deepEqual(await selectPairing(input('2','abc','+55 (11) 99999-1234')),{method:'code',phone:'5511999991234'});
    assert.equal(await selectPairing(input('2',null)),null);
});

test('apaga a sessão somente ao confirmar e inicia novo pareamento',async () => {
    for (const decision of ['s','n',null]) {
        let starts = 0, resets = 0;
        await runLogin({
            start:async () => ++starts === 1 ? {finished:Promise.resolve({reset:true,reason:'falha'})} : null,
            reset:async () => { resets++; },
            terminal:async questions => questions(async () => decision),
            write:()=>{}
        });
        assert.equal(resets,decision==='s' ? 1 : 0);
        assert.equal(starts,decision==='s' ? 2 : 1);
    }
    assert.equal(disconnectAction(515,{restartRequired:515},true),'restart');
    assert.equal(disconnectAction(408,{loggedOut:401},false),'retry');
    assert.equal(disconnectAction(429,{loggedOut:401},true),'stop');
});

test('reset mantém a trava e preserva arquivos alheios à sessão e à fila',async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'zap-reset-test-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const auth = path.join(dir,'auth'), data = path.join(dir,'data');
    await fs.mkdir(auth);
    await fs.mkdir(path.join(data,'pending-requests'),{recursive:true});
    const write = file => fs.writeFile(file,'{}');
    await Promise.all([
        write(path.join(auth,'creds.json')),write(path.join(auth,'session-device.json')),write(path.join(auth,'keep.json')),
        write(path.join(data,'state.json')),write(path.join(data,'pending-requests','a'.repeat(64)+'.pending'))
    ]);
    const release = acquireSessionLock(auth);
    try { await assert.rejects(resetLocalSession(auth,data),/Outra instância/); }
    finally { release(); }
    await resetLocalSession(auth,data);
    assert.deepEqual(await fs.readdir(auth),['keep.json']);
    assert.deepEqual(await fs.readdir(path.join(data,'pending-requests')),[]);
    assert.deepEqual(await fs.readdir(data),['pending-requests','state.json']);
});

test('solicita um código por socket e reconecta após 515 sem pedir novo login',async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'zap-pair-test-'));
    const saved = {authDir:config.authDir,dataDir:config.dataDir};
    config.authDir = path.join(dir,'auth');
    config.dataDir = path.join(dir,'data');
    t.after(async () => { Object.assign(config,saved); await fs.rm(dir,{recursive:true,force:true}); });
    const real = await import('baileys');
    const sockets = [], codes = [];
    let selected = 0, requests = 0;
    const baileys = {...real,
        fetchLatestWaWebVersion:async()=>({isLatest:true,version:[2,3000,1]}),
        default:({auth}) => {
            const ev = new EventEmitter(), ws = new EventEmitter();
            const socket = {auth,ev,ws,end:()=>{},requestPairingCode:async phone => {
                requests++;
                assert.equal(phone,'5511999991234');
                auth.creds.me = {id:phone+'@s.whatsapp.net'};
                return 'ABCD1234';
            }};
            sockets.push(socket);
            return socket;
        }
    };
    const session = await start({baileys,choosePairing:async()=>{
        selected++;
        return {method:'code',phone:'5511999991234'};
    },showPairingCode:code=>codes.push(code)});
    t.after(()=>session.stop());
    const first = sockets[0];
    first.ev.emit('connection.update',{qr:'local-simulado-1'});
    first.ev.emit('connection.update',{qr:'local-simulado-2'});
    first.ev.emit('connection.update',{qr:'local-simulado-3'});
    await delay(0);
    assert.deepEqual(codes,['ABCD1234']);
    assert.equal(requests,1);
    first.auth.creds.account = {};
    first.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
    for (let i=0;i<80 && sockets.length<2;i++) await delay(25);
    assert.equal(sockets.length,2);
    assert.equal(selected,1);
    const second = sockets[1];
    second.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}});
    assert.equal((await session.finished).reset,true);
    assert.ok((await fs.readdir(config.authDir)).includes('creds.json'));
});

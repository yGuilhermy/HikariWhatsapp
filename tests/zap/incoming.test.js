const test = require('node:test');
const assert = require('node:assert/strict');
const {identityHistoryFilter,createIncomingMonitor,incomingKind} = require('../../src/whatsapp/incoming');

test('permite sincronizar identidades e mantém RECENT, FULL e ON_DEMAND desativados', async () => {
    const {proto,PROCESSABLE_HISTORY_TYPES} = await import('baileys');
    const types = proto.HistorySync.HistorySyncType;
    const filter = identityHistoryFilter(types);
    assert.deepEqual(PROCESSABLE_HISTORY_TYPES.filter(syncType=>filter({syncType})),[
        types.INITIAL_BOOTSTRAP,types.NON_BLOCKING_DATA
    ]);
});

test('não trata mensagens próprias, stubs e mensagens vazias como pedidos de chat', () => {
    assert.equal(incomingKind({key:{fromMe:true},message:{conversation:'oi'}},2),'próprias');
    assert.equal(incomingKind({messageStubType:2,message:{}},2),'criptografadas');
    assert.equal(incomingKind({key:{}},2),'sem conteúdo');
    assert.equal(incomingKind({key:{},message:{conversation:'oi'}},2),null);
});

test('o diagnóstico acumula contadores e pode ser encerrado', async () => {
    let resolve;
    const report = new Promise(done => { resolve = done; });
    const monitor = createIncomingMonitor(resolve,5);
    const keepAlive = setTimeout(()=>{},50);
    try {
        monitor.count('frames');
        monitor.count('frames');
        monitor.count('upsert');
        assert.deepEqual({...await report},{frames:2,upsert:1});
    } finally {
        clearTimeout(keepAlive);
        monitor.close();
    }
});

function identityHistoryFilter({INITIAL_BOOTSTRAP,NON_BLOCKING_DATA}) {
    return ({syncType}) => syncType === INITIAL_BOOTSTRAP || syncType === NON_BLOCKING_DATA;
}

function createIncomingMonitor(report, windowMs = 2500) {
    let counts = Object.create(null);
    let timer;
    const finish = () => {
        clearTimeout(timer);
        timer = undefined;
        counts = Object.create(null);
    };
    return {
        count(kind) {
            counts[kind] = (counts[kind] || 0) + 1;
            if (timer) return;
            timer = setTimeout(() => {
                const result = counts;
                finish();
                report(result);
            },windowMs);
            timer.unref();
        },
        close:finish
    };
}

function incomingKind(raw, ciphertext) {
    if (raw.key?.fromMe) return 'próprias';
    if (raw.messageStubType === ciphertext && ciphertext !== undefined) return 'criptografadas';
    if (!raw.message) return 'sem conteúdo';
    return null;
}
module.exports = {identityHistoryFilter,createIncomingMonitor,incomingKind};

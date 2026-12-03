const readline = require('node:readline');

async function withTerminal(askQuestions) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
    const input = readline.createInterface({input:process.stdin,output:process.stdout});
    const lines = input[Symbol.asyncIterator]();
    try {
        return await askQuestions(async prompt => {
            process.stdout.write(prompt);
            const {value,done} = await lines.next();
            return done ? null : value.trim();
        });
    } finally {
        input.close();
    }
}

async function selectPairing(ask) {
    for (;;) {
        const answer = (await ask('Parear por [1] QR Code ou [2] código? [Enter cancela] '))?.toLowerCase();
        if (!answer) return null;
        if (answer === '1' || answer === 'qr') return {method:'qr'};
        if (!['2','codigo','código'].includes(answer)) continue;
        for (;;) {
            const phone = await ask('Seu número com DDI e DDD [Enter cancela]: ');
            if (!phone) return null;
            const digits = phone.replace(/[+()\s-]/g,'');
            if (/^[1-9]\d{7,14}$/.test(digits)) return {method:'code',phone:digits};
        }
    }
}

function disconnectAction(code, reasons, pairing) {
    if (code === reasons.restartRequired) return 'restart';
    if (code === 429) return 'stop';
    if ([reasons.loggedOut,reasons.badSession,reasons.connectionReplaced,reasons.forbidden,
        reasons.multideviceMismatch,405,406].some(reason => reason !== undefined && reason === code)) return 'reset';
    if (pairing) return 'reset';
    return 'retry';
}

async function runLogin({start, reset, terminal=withTerminal, write=line=>process.stdout.write(line+'\n')}) {
    for (;;) {
        let outcome;
        try {
            const session = await start({
                choosePairing:async () => {
                    const choice = await terminal(selectPairing);
                    if (!choice) write('Pareamento cancelado. Para parear, inicie a HikariZap em um terminal interativo.');
                    return choice;
                },
                showPairingCode:code => write('Código de pareamento: '+code+'\nNo WhatsApp, abra Aparelhos conectados e escolha conectar com número de telefone.')
            });
            if (!session) return;
            outcome = await session.finished;
        } catch (error) {
            if (error.code !== 'WA_AUTH_INVALID') throw error;
            outcome = {reset:true,reason:'As credenciais da sessão não puderam ser lidas.'};
        }
        if (!outcome?.reset) return;
        write(outcome.reason);
        const approved = await terminal(async ask => {
            const answer = (await ask('Invalidar a sessão local e parear novamente? [s/N] '))?.toLowerCase();
            return answer === 's' || answer === 'sim';
        });
        if (!approved) {
            write('Sessão preservada. HikariZap encerrada.');
            return;
        }
        await reset();
        write('Sessão local apagada. Escolha como deseja parear novamente.');
    }
}

module.exports = {disconnectAction,runLogin,selectPairing};

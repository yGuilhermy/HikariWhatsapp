const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

function acquireSessionLock(directory) {
    const file = path.join(directory,'hikari-process.lock');
    const content = JSON.stringify({pid:process.pid,token:randomUUID()});
    for (let attempt=0;attempt<2;attempt++) {
        let descriptor;
        try {
            descriptor = fs.openSync(file,'wx',0o600);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const previous = fs.readFileSync(file,'utf8');
            let pid;
            try { pid = JSON.parse(previous).pid; } catch {}
            if (!Number.isInteger(pid) || pid <= 0) throw new Error('Trava de sessão inválida; confira se outra Hikari está aberta antes de remover hikari-process.lock.');
            let running = true;
            try { process.kill(pid,0); } catch (reason) {
                if (reason.code === 'ESRCH') running = false;
            }
            if (running) throw new Error('Outra instância já está usando esta sessão WhatsApp. Encerre-a antes de iniciar novamente.');
            if (fs.readFileSync(file,'utf8') === previous) fs.unlinkSync(file);
            continue;
        }
        try { fs.writeFileSync(descriptor,content); } finally { fs.closeSync(descriptor); }
        return () => {
            try { if (fs.readFileSync(file,'utf8') === content) fs.unlinkSync(file); } catch {}
        };
    }
    throw new Error('Não foi possível reservar a sessão WhatsApp para esta instância.');
}

async function withSendDeadline(send, timeoutMs, onTimeout) {
    let timer;
    try {
        return await Promise.race([
            Promise.resolve().then(send),
            new Promise((_,reject) => {
                timer = setTimeout(() => {
                    const error = Object.assign(new Error('O transporte do WhatsApp não concluiu o envio.'),{code:'WA_SEND_TIMEOUT',silent:true});
                    reject(error);
                    onTimeout?.(error);
                },timeoutMs);
            })
        ]);
    } finally { clearTimeout(timer); }
}

function createTypingIndicator(sendPresence, {delayMs=500, refreshMs=8000}={}) {
    const chats = new Map();
    const send = (type,jid) => { void Promise.resolve().then(() => sendPresence(type,jid)).catch(() => {}); };

    function start(jid, signal) {
        if (signal?.aborted) return () => {};
        let entry = chats.get(jid);
        if (!entry) {
            entry = {users:new Set(),shown:false};
            chats.set(jid,entry);
            const show = () => {
                entry.shown = true;
                send('composing',jid);
                entry.timer = setTimeout(show,refreshMs);
                entry.timer.unref?.();
            };
            entry.timer = setTimeout(show,delayMs);
            entry.timer.unref?.();
        }
        const stop = () => {
            signal?.removeEventListener('abort',stop);
            if (!entry.users.delete(stop) || entry.users.size) return;
            clearTimeout(entry.timer);
            chats.delete(jid);
            if (entry.shown) send('paused',jid);
        };
        entry.users.add(stop);
        signal?.addEventListener('abort',stop,{once:true});
        return stop;
    }

    function clear() {
        for (const entry of chats.values()) for (const stop of entry.users) stop();
    }

    return {start,clear};
}

function createSendLimiter({
    send,isActive,onRestricted,onLimit,onRateLimit,windowMs=60000,minGapMs=2000,
    globalLimit=20,chatLimit=6,now=Date.now,sleep=delay
}) {
    const normalLane = {transport:Promise.resolve(),pending:0,limit:20};
    const helpLane = {transport:Promise.resolve(),pending:0,limit:3};
    const stickerLane = {transport:Promise.resolve(),pending:0,limit:2};
    const noticeLane = {transport:Promise.resolve(),pending:0,limit:4};
    let lastAttempt = -Infinity;
    let cooldownUntil = 0;
    let recent = [];
    const byChat = new Map();
    const unavailable = () => Object.assign(new Error('Conexão interrompida antes do envio.'),{silent:true});

    return async (socket,jid,payload,options = {},signal,kind = 'normal') => {
        const lane = kind === 'sticker' ? stickerLane : kind === 'notice' ? noticeLane :
            kind === 'help' || kind === true ? helpLane : normalLane;
        signal?.throwIfAborted();
        if (lane.pending >= lane.limit) {
            throw Object.assign(new Error('Fila de envios cheia.'),{code:'SEND_QUEUE_FULL'});
        }
        lane.pending++;
        try {
            for (;;) {
                signal?.throwIfAborted();
                if (!isActive(socket)) throw unavailable();
                const busy = lane.transport;
                await busy;
                if (busy !== lane.transport) continue;
                signal?.throwIfAborted();
                if (!isActive(socket)) throw unavailable();
                const at = now();
                recent = recent.filter(time=>at-time<windowMs);
                for (const [chat,times] of byChat) {
                    const live = times.filter(time=>at-time<windowMs);
                    if (live.length) byChat.set(chat,live); else byChat.delete(chat);
                }
                const times = byChat.get(jid) || [];
                if (lane === noticeLane && (recent.length >= globalLimit - 2 || times.length >= chatLimit - 2)) {
                    throw Object.assign(new Error('Janela de avisos ocupada.'),{silent:true});
                }
                // Leave capacity for chat replies even when the sticker queue is saturated.
                const stickerSend = lane === stickerLane;
                const globalBudget = stickerSend ? Math.max(1,globalLimit-2) : globalLimit;
                const chatBudget = stickerSend ? Math.max(1,chatLimit-1) : chatLimit;
                const wait = Math.max(0,cooldownUntil-at,lastAttempt+minGapMs-at,
                    recent.length>=globalBudget ? recent[recent.length-globalBudget]+windowMs-at : 0,
                    times.length>=chatBudget ? times[times.length-chatBudget]+windowMs-at : 0);
                if (wait) {
                    onLimit?.();
                    try { await sleep(wait,undefined,{signal}); }
                    catch (error) { throw signal?.reason || error; }
                    continue;
                }
                lastAttempt = at;
                recent.push(at);
                byChat.set(jid,[...times,at]);
                const sending = Promise.resolve().then(async () => {
                    try { return await send(socket,jid,payload,options); }
                    catch (error) {
                        const code = Number(error?.output?.statusCode || error?.statusCode || error?.response?.status);
                        if (code === 429) {
                            cooldownUntil = Math.max(cooldownUntil,now()+windowMs);
                            onRateLimit?.();
                            error.silent = true;
                        } else if ([401,403].includes(code)) {
                            onRestricted(code);
                            error.silent = true;
                        }
                        throw error;
                    }
                });
                lane.transport = sending.catch(() => {});
                return await sending;
            }
        } finally { lane.pending--; }
    };
}
module.exports = {acquireSessionLock,createSendLimiter,withSendDeadline,createTypingIndicator};

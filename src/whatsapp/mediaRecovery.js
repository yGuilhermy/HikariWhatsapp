const {userJid} = require('./jid');

function isViewOnce(content) {
    for (let i = 0; content && i < 5; i++) {
        if (content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension) return true;
        content = content.ephemeralMessage?.message;
    }
    return false;
}

function createQuotedMediaRecovery({request, normalize, identifyChat, timeoutMs=9000, now=Date.now}) {
    const requested = new Map();
    let active = 0;
    const target = (chatId,id) => JSON.stringify([chatId,id]);

    function accept(raw) {
        const entry = requested.get(target(identifyChat(raw.key?.remoteJid),raw.key?.id));
        if (!entry || now() >= entry.until) return false;
        const content = raw.message;
        const node = normalize(content)?.[entry.type+'Message'];
        if (!isViewOnce(content) && !node?.viewOnce && (node?.url || node?.directPath)) entry.finish?.(node);
        return true;
    }

    async function recover(message,signal) {
        const {chatId,transportJid,isGroup,isReplyToBot,quotedMessageId,quotedParticipant,mediaType,mediaOnce} = message;
        if (!quotedMessageId || mediaOnce || signal?.aborted || (isGroup && !userJid(quotedParticipant))) return;
        const key = target(chatId,quotedMessageId);
        const at = now();
        for (const [id,entry] of requested) if (at >= entry.until) requested.delete(id);
        const existing = requested.get(key);
        if (existing) return existing.type === mediaType ? existing.promise : undefined;
        if (active >= 4 || requested.size >= 128) return;

        const messageKey = {remoteJid:transportJid,id:quotedMessageId,fromMe:isReplyToBot};
        if (isGroup) messageKey.participant = userJid(quotedParticipant);
        const entry = {type:mediaType,until:at+60000};
        entry.promise = new Promise(resolve => {
            let timer;
            const abort = () => finish();
            const finish = node => {
                clearTimeout(timer);
                signal?.removeEventListener('abort',abort);
                entry.finish = undefined;
                active--;
                resolve(node);
            };
            entry.finish = finish;
            active++;
            timer = setTimeout(abort,timeoutMs);
            signal?.addEventListener('abort',abort,{once:true});
        });
        requested.set(key,entry);
        void Promise.resolve().then(() => {
            if (entry.finish) return request(messageKey);
        }).catch(() => entry.finish?.());
        return entry.promise;
    }

    function clear() {
        for (const entry of requested.values()) entry.finish?.();
        requested.clear();
    }

    return {recover,accept,clear};
}

module.exports = {createQuotedMediaRecovery,isViewOnce};

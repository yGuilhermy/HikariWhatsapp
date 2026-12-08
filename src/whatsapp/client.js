const fs = require('node:fs');
const {AsyncLocalStorage} = require('node:async_hooks');
const path = require('node:path');
const config = require('../config');
const {Store} = require('./store');
const {Inbox} = require('./inbox');
const {openAuthState} = require('./authState');
const {disconnectAction} = require('./login');
const {identityHistoryFilter,createIncomingMonitor,incomingKind} = require('./incoming');
const {createRouter} = require('./router');
const {sendWithServerAck} = require('./creatorFeedback');
const {logger,errorReporter} = require('../utils/logger');
const {formatOwnerAlert} = require('../utils/errorReporter');
const {mediaError} = require('../services/mediaErrors');
const {createQuotedMediaRecovery,isViewOnce} = require('./mediaRecovery');
const {acquireSessionLock,createSendLimiter,withSendDeadline,createTypingIndicator} = require('./runtime');

const {userJid,chatJid,isPhoneJid,IdentityMap} = require('./jid');
function createSentMessageCache(sameUser, {limit=256,maxAgeMs=30*60_000,now=Date.now} = {}) {
    const messages = new Map();
    return {
        remember(sent) {
            const {key,message} = sent || {};
            if (!key?.id || !key.remoteJid || !message) return;
            messages.delete(key.id);
            messages.set(key.id,{jid:key.remoteJid,message,expiresAt:now()+maxAgeMs});
            if (messages.size > limit) messages.delete(messages.keys().next().value);
        },
        get({id,remoteJid}) {
            const record = messages.get(id);
            if (!record) return;
            if (now() >= record.expiresAt) {
                messages.delete(id);
                return;
            }
            if (record.jid === remoteJid || sameUser(record.jid,remoteJid)) return record.message;
        }
    };
}

function createRecentMediaCache({now=Date.now,limit=256,maxAgeMs=30*60_000}={}) {
    const entries = new Map();
    return message => {
        const {chatId,id,mediaType,mediaNode,mediaFromQuote,quotedMessageId,mediaOnce} = message;
        if (mediaNode?.url || mediaNode?.directPath) {
            if (!mediaFromQuote && !mediaOnce && !mediaNode.viewOnce) {
                const {url,directPath,mediaKey,fileLength,mimetype} = mediaNode;
                entries.set(JSON.stringify([chatId,id,mediaType]),{node:{url,directPath,mediaKey,fileLength,mimetype},at:now()});
                if (entries.size > limit) entries.delete(entries.keys().next().value);
            }
            return mediaNode;
        }
        if (!mediaFromQuote || !quotedMessageId || mediaOnce || mediaNode?.viewOnce) return mediaNode;
        const key = JSON.stringify([chatId,quotedMessageId,mediaType]);
        const saved = entries.get(key);
        if (!saved) return mediaNode;
        if (now()-saved.at >= maxAgeMs) {
            entries.delete(key);
            return mediaNode;
        }
        return saved.node;
    };
}

function releaseInitialBuffer(events, isActive, onRelease) {
    if (!isActive() || !events.isBuffering()) return false;
    events.flush();
    onRelease();
    return true;
}

function isRecentIncoming(type, raw, now = Date.now()) {
    if (type === 'notify') return true;
    if (type !== 'append') return false;
    const timestamp = Number(raw.messageTimestamp) * 1000;
    return Number.isFinite(timestamp) && timestamp >= now - 120000 && timestamp <= now + 15000;
}
function normalizeIncoming(raw, normalizeMessageContent, {botJids = [], sentMessageKeys, identities} = {}) {
    const jid = raw.key?.remoteJid;
    if (!chatJid(jid) || raw.key?.fromMe || !raw.message) return null;
    const isGroup = jid.endsWith('@g.us');
    const content = normalizeMessageContent(raw.message) || {};
    if (content.protocolMessage || content.reactionMessage ||
        !['conversation','extendedTextMessage','imageMessage','videoMessage','audioMessage','stickerMessage'].some(type=>content[type])) return null;
    const textNode = content.extendedTextMessage || content.imageMessage || content.videoMessage || content.audioMessage || content.stickerMessage || {};
    const context = textNode.contextInfo || {};
    // WhatsApp sends the HD copy with a separate message key in a dual upload.
    const pairedType = context.pairedMediaType;
    if (pairedType === 2 || pairedType === 4) return null; // HD_VIDEO_CHILD / HD_IMAGE_CHILD
    const associations = [raw.message, content].map(message => message.messageContextInfo?.messageAssociation);
    if (associations.some(association => {
        const parentId = association?.parentMessageKey?.id;
        const type = association?.associationType;
        return parentId && parentId !== raw.key.id && (type === 5 || type === 10); // HD video/image dual upload
    })) return null;
    const quoted = context.quotedMessage;
    const currentType = ['image','audio','video','sticker'].find(t => content[`${t}Message`]);
    const quotedContent = quoted ? normalizeMessageContent(quoted) || {} : {};
    const mediaContent = currentType ? content : quotedContent;
    const mediaType = currentType || ['image','audio','video','sticker'].find(t => mediaContent[`${t}Message`]);
    identities?.learnMessageKey(raw.key,isGroup);
    const candidates=(isGroup?[raw.key.participantPn,raw.key.participantAlt,raw.key.senderPn]:[raw.key.senderPn,raw.key.remoteJidAlt]).map(userJid).filter(Boolean);
    const primary=isGroup ? [raw.key.participant,raw.participant,raw.key.participantAlt].map(userJid).find(Boolean) : userJid(jid);
    const senderId=identities?.resolve(primary)||primary;
    const canonicalSender=isPhoneJid(senderId)?senderId:candidates.find(isPhoneJid)||senderId;
    if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(canonicalSender)) return null;
    const chatId = isGroup ? jid : canonicalSender;
    const replyJid = !isGroup && isPhoneJid(canonicalSender) ? canonicalSender : jid;
    const senderAliases=[...new Set([primary,canonicalSender,...(identities?.aliases(canonicalSender)||[])].filter(Boolean))];
    const bots=new Set(botJids.map(userJid).filter(Boolean));
    const isBot=id=>[...bots].some(bot=>identities?identities.same(id,bot):userJid(id)===bot);
    const quoteSenders = [context.participant, context.participantAlt].map(userJid).filter(Boolean);
    const isReplyToBot = Boolean(quoted && (quoteSenders.some(isBot) ||
        (context.stanzaId && (sentMessageKeys?.has(`${chatId}:${context.stanzaId}`) || sentMessageKeys?.has(`${jid}:${context.stanzaId}`)))));
    const quotedAuthor = isReplyToBot ? 'Hikari' : quoteSenders.some(id =>
        senderAliases.includes(id) || identities?.same(id, canonicalSender)) ? 'pessoa do pedido atual' :
        quoteSenders.length ? 'outro participante' : 'autoria não identificada';
    return {id:raw.key.id,key:raw.key,chatId,senderId:canonicalSender,senderAliases,transportJid:jid,replyJid,fromMe:false,isGroup,receivedAt:Date.now(),
        senderName:String(raw.pushName || 'Participante').replace(/[\r\n]/g,' ').slice(0,80),
        isBotMentioned:(textNode.contextInfo?.mentionedJid || []).some(isBot),
        isReplyToBot, quotedAuthor: quoted ? quotedAuthor : undefined,
        text:content.conversation || textNode.text || textNode.caption || '',
        hasMedia:Boolean(mediaType),mediaType,mediaFromQuote:Boolean(!currentType && mediaType),mediaNode:mediaContent[`${mediaType}Message`],
        mediaOnce:isViewOnce(currentType ? raw.message : quoted) || Boolean(mediaContent[mediaType+'Message']?.viewOnce),
        quotedMessageId:quoted ? context.stanzaId : undefined,
        quotedParticipant:quoted ? quoteSenders[0] : undefined,
        quotedText:quotedContent.conversation || quotedContent.extendedTextMessage?.text || ''};
}
async function start({choosePairing,showPairingCode,store = new Store(),baileys} = {}) {
    const wa = baileys || await import('baileys');
    const pino = require('pino');
    const qrcode = require('qrcode-terminal');
    fs.mkdirSync(config.authDir,{recursive:true,mode:0o700});
    fs.chmodSync(config.authDir,0o700);
    let releaseLock;
    try { releaseLock = acquireSessionLock(config.authDir); }
    catch (error) {
        logger.event('warn','session-lock',error.message);
        throw error;
    }
    process.once('exit',releaseLock);
    let auth, pairing, webVersion;
    try {
        auth = await openAuthState(config.authDir,wa);
        const creds = auth.state.creds;
        if (!creds.me?.id || !creds.account) {
            pairing = await choosePairing();
            if (!pairing) {
                releaseLock();
                process.removeListener('exit',releaseLock);
                return null;
            }
            delete creds.me;
            delete creds.pairingCode;
        }
        webVersion = await wa.fetchLatestWaWebVersion({signal:AbortSignal.timeout(7000)});
    } catch (error) {
        releaseLock();
        process.removeListener('exit',releaseLock);
        if (error.code === 'WA_AUTH_INVALID') logger.event('error','session-invalid',error);
        throw error;
    }
    const {state,saveCreds,flush} = auth;
    if (!webVersion.isLatest) logger.warn('Não foi possível consultar a versão atual do WhatsApp Web; usando a versão do Baileys.');
    logger.system(pairing ? 'Aguardando pareamento no WhatsApp.' : 'Sessão salva encontrada; validando login no WhatsApp.');
    if (config.notifyOwnerOnConnect && !config.ownerNumbers.length) logger.warn('Configure WHATSAPP_OWNER_NUMBERS para receber a confirmação de conexão.');
    const router = createRouter({store});
    const inbox = new Inbox(path.join(config.dataDir,'pending-requests'),wa.BufferJSON,reason => {
        if (reason === 'delivery') logger.warn('Pedido recuperado com envio incerto; reenvio automático suprimido.');
        else logger.warn('Pedido persistido vencido ou inválido descartado.');
    });
    const processing = new Set();
    let replayTimer, initialBufferTimer, detachErrorNotifier;
    const identities = new IdentityMap(path.join(config.dataDir,'identities.json'));
    const flushIdentities = () => identities.flush();
    process.once('exit',flushIdentities);
    const sentMessageKeys = new Set();
    const resolveMedia = createRecentMediaCache();
    const sentMessages = createSentMessageCache((first,second) => identities.same(first,second));
    let socket, timer, stableTimer, stopping = false, attempts = 0, qrCount = 0;
    let saveChain = Promise.resolve();
    let settle, stopPromise;
    const finished = new Promise(resolve => { settle = resolve; });
    const endSession = (reason, reset = false) => {
        if (stopping) return;
        void stop(reason).catch(error => logger.event('error','auth-save',error)).then(() => settle({reason,reset}));
    };
    function halt(reason) {
        if (stopping) return;
        stopping = true;
        detachErrorNotifier?.();
        clearTimeout(timer);
        clearTimeout(stableTimer);
        clearInterval(replayTimer);
        clearTimeout(initialBufferTimer);
        router.pause();
        logger.event('warn', 'restricted', reason);
        const closing = socket;
        socket = null;
        closing?.end(new Error('Conexão interrompida por proteção local.'));
    }
    const retryDelay = () => Math.min(120000,10000*2**Math.min(attempts,4));
    const sendSoundSticker = config.soundStickersEnabled
        ? require('./soundSticker').createSoundStickerSender(wa)
        : null;
    const delivery = new AsyncLocalStorage();
    const sendWithRecovery = (current, send, timeoutMs, reportOnly) => withSendDeadline(send,timeoutMs,error => {
        if (reportOnly || stopping || socket !== current) return;
        logger.warn('Tempo limite no transporte do WhatsApp. Reconectando com a sessão salva; envio incerto não será repetido.');
        current.end(error);
    });
    const sendLimited = createSendLimiter({
        send:(current,jid,payload,{beforeSend,reportOnly,...options}) => sendWithRecovery(current,
            () => delivery.run(beforeSend, () => payload.stickerAudio && sendSoundSticker
                ? sendSoundSticker(current,jid,payload,options,() => !stopping && socket === current)
                : current.sendMessage(jid,payload,options)), reportOnly ? 10000 : options.mediaUploadTimeoutMs ? 90000 : 45000,reportOnly).then(sent => {
                sentMessages.remember(sent);
                return sent;
            }),
        isActive:current => !stopping && socket === current,
        onRateLimit:() => logger.event('warn','send-rate-limit'),
        onRestricted:code => endSession(`Envio recusado pelo WhatsApp (${code}); novos envios e reconexões interrompidos. Confira a conta no aplicativo oficial.`)
    });
    const notifiedOwners = new Set();
    const notifyingOwners = new Set();
    async function notifyOwners(currentSocket) {
        if (!config.notifyOwnerOnConnect) return;
        for (const phone of new Set(config.ownerNumbers)) {
            if (stopping || socket !== currentSocket) return;
            if (notifiedOwners.has(phone) || notifyingOwners.has(phone)) continue;
            notifyingOwners.add(phone);
            try {
                await sendLimited(currentSocket,`${phone}@s.whatsapp.net`,{text:'Hikari Zap conectada ao WhatsApp e pronta para receber mensagens. Login confirmado; conversas privadas e grupos disponíveis.'});
                notifiedOwners.add(phone);
                logger.system('Confirmação de conexão enviada ao proprietário.');
            } catch {
                logger.warn('Não foi possível enviar a confirmação ao proprietário. Confira o número configurado; o bot continuará funcionando.');
            } finally {
                notifyingOwners.delete(phone);
            }
        }
    }
    function reconnect(delay) {
        if (stopping) return;
        attempts++;
        clearTimeout(timer);
        logger.info(`Reconexão ${attempts} agendada em ${Math.ceil(delay/1000)} segundos.`);
        timer = setTimeout(() => connect().catch(error => {
            logger.event('error','reconnect-failure',error);
            if (!stopping) reconnect(retryDelay());
        }),delay);
    }
    async function connect() {
        if (stopping) return;
        await saveChain;
        if (stopping) return;
        socket = wa.default({...(webVersion.isLatest ? {version:webVersion.version} : {}),auth:state,logger:pino({level:'silent'}),markOnlineOnConnect:false,syncFullHistory:false,
            shouldSyncHistoryMessage:identityHistoryFilter(wa.proto.HistorySync.HistorySyncType),
            defaultQueryTimeoutMs:45000,
            getMessage:async key => sentMessages.get(key),
            patchMessageBeforeSending:message => {
                delivery.getStore()?.();
                return message;
            }
        });
        const currentSocket = socket;
        // Count transport and routing separately. No message data goes into this report.
        const incoming = createIncomingMonitor(counts => {
            const stage = Object.entries(counts).map(([kind,count])=>kind+'='+count).join(', ');
            logger.event('zap','incoming-flow','Entrada WhatsApp: '+stage+'.');
        });
        currentSocket.ws.on('CB:message',() => incoming.count('frames'));
        currentSocket.ws.on('CB:status',() => incoming.count('status'));

        const quotedRecovery = createQuotedMediaRecovery({
            request:key => currentSocket.requestPlaceholderResend(key),
            normalize:wa.normalizeMessageContent,
            identifyChat:jid => identities.resolve(jid) || jid
        });
        const typing = createTypingIndicator((type,jid) => {
            if (!stopping && socket === currentSocket && currentSocket.ws.isOpen) {
                return currentSocket.sendPresenceUpdate(type,jid);
            }
        });
        const learnContacts = contacts => {
            if(stopping||socket!==currentSocket)return;
            for(const contact of contacts||[])identities.learnContact(contact);
        };
        currentSocket.ev.on('contacts.upsert',learnContacts);
        currentSocket.ev.on('contacts.update',learnContacts);
        currentSocket.ev.on('chats.phoneNumberShare',pair => {
            if(!stopping&&socket===currentSocket)identities.learn([pair.lid,pair.jid]);
        });
        currentSocket.ev.on('groups.upsert',groups => {
            if(!stopping&&socket===currentSocket)for(const group of groups||[])learnContacts(group.participants);
        });
        currentSocket.ws.on('CB:ack,class:message', ({attrs}) => {
            if (stopping || socket !== currentSocket || !attrs?.id) return;
            const id = String(attrs.id).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64);
            if (attrs.error) {
                const reason = String(attrs.error).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,48);
                logger.event('warn','send-rejected', 'Servidor WhatsApp recusou ' + id + ' (código ' + reason + ').');
            } else {
                logger.event('zap','send-server-ack','Servidor WhatsApp confirmou o recebimento de ' + id + '.');
            }
        });
        currentSocket.ev.on('messages.update', updates => {
            if (stopping || socket !== currentSocket) return;
            for (const {key,update} of updates) {
                if (!key?.fromMe || !key.id) continue;
                if (update?.status === wa.proto.WebMessageInfo.Status.DELIVERY_ACK) {
                    logger.event('zap','send-delivered','Entrega confirmada pelo WhatsApp para a mensagem ' + key.id + '.');
                }
            }
        });
        currentSocket.ev.on('creds.update',() => {
            if (stopping || socket !== currentSocket) return;
            const persist = saveCreds;
            saveChain = saveChain.then(persist).catch(error => logger.event('error','auth-save',error));
        });
        let pairingRequested = false;
        currentSocket.ev.on('connection.update',update => {
            if (update.connection === 'close') {
                if (socket === currentSocket) detachErrorNotifier?.();
                incoming.close();
                typing.clear();
                quotedRecovery.clear();
            }
            if (stopping || socket !== currentSocket) return;
            if (update.receivedPendingNotifications) clearTimeout(initialBufferTimer);
            if (update.qr) {
                if (!pairing) {
                    endSession('O WhatsApp solicitou pareamento para a sessão salva.', true);
                    return;
                }
                qrCount++;
                if (pairing.method === 'code') {
                    if (!pairingRequested) {
                        pairingRequested = true;
                        currentSocket.requestPairingCode(pairing.phone).then(code => {
                            if (!stopping && socket === currentSocket) showPairingCode(code);
                        }).catch(error => {
                            if (stopping || socket !== currentSocket) return;
                            logger.event('error','pairing-failure',error);
                            endSession('O WhatsApp não forneceu um código de pareamento.', true);
                        });
                    }
                } else if (qrCount > 2) {
                    endSession('Prazo de pareamento encerrado.', true);
                } else {
                    logger.event('system', 'pairing');
                    qrcode.generate(update.qr, { small: true }, drawing => process.stdout.write(drawing));
                }
            }
            if (update.connection === 'open') {
                pairing = null;
                qrCount = 0;
                identities.learn([socket.user?.id,socket.user?.lid,state.creds.me?.id,state.creds.me?.lid]);
                clearTimeout(stableTimer);
                stableTimer = setTimeout(() => { attempts = 0; },120000);
                logger.event('system', 'online', 'Login confirmado. Hikari Zap conectada; chats privados e grupos.');
                const owner = config.ownerNumbers[0];
                const recipient = owner ? owner+'@s.whatsapp.net' : config.ownerJids[0];
                if (config.notifyOwnerErrors && recipient) {
                    detachErrorNotifier?.();
                    detachErrorNotifier = errorReporter.setNotifier(record=>sendLimited(
                        currentSocket,recipient,{text:formatOwnerAlert(record)},{reportOnly:true},
                        AbortSignal.timeout(12000),'notice'
                    ));
                }
                clearTimeout(initialBufferTimer);
                initialBufferTimer = setTimeout(() => {
                    releaseInitialBuffer(currentSocket.ev,
                        () => !stopping && socket === currentSocket,
                        () => logger.event('warn','initial-buffer-released'));
                },10000);
                initialBufferTimer.unref();
                currentSocket.fetchAccountReachoutTimelock?.().then(status => {
                    if (stopping || socket !== currentSocket) return;
                    if (status.isActive) {
                        const until = status.timeEnforcementEnds;
                        logger.event('warn','send-restricted',
                            'WhatsApp relatou restrição de envio ativa (' + status.enforcementType + ')' +
                            (Number.isFinite(until?.getTime()) ? ' até ' + until.toISOString() : ' sem horário de término informado') + '.');
                    } else logger.event('zap','send-standing-ok','WhatsApp não informou restrição de alcance ativa na sessão vinculada.');
                }).catch(error => {
                    if (stopping || socket !== currentSocket) return;
                    const code = Number(error?.output?.statusCode);
                    logger.event('warn','send-standing-unknown','WhatsApp não respondeu à consulta de restrições' +
                        (Number.isInteger(code) ? ' (código ' + code + ')' : '') + '.');
                });
                notifyOwners(currentSocket).catch(() => logger.warn('Falha na confirmação ao proprietário.'));
                const recover = () => {
                    if (stopping || socket !== currentSocket || router.queue.paused) return;
                    try {
                        for (const [id,record] of inbox.recovered(id=>processing.has(id))) {
                            if (router.canRecover(record)) dispatch(record.raw,true);
                        }
                    } catch (error) { logger.event('error','queue-recovery',error); }
                };
                clearInterval(replayTimer);
                replayTimer = setInterval(recover,2000);
                recover();
            }
            if (update.connection === 'close') {
                const persist = saveCreds;
                saveChain = saveChain.then(persist).catch(error => logger.event('error','auth-save',error));
                socket = null;
                router.cancelPending();
                clearTimeout(initialBufferTimer);
                clearInterval(replayTimer);
                clearTimeout(timer);
                clearTimeout(stableTimer);
                const error = update.lastDisconnect?.error;
                const code = Number(error?.output?.statusCode) || undefined;
                const reasonNode = Array.isArray(error?.data?.content) ? error.data.content.find(node => node?.tag) : null;
                const reason = String(reasonNode?.tag || error?.data?.reason || error?.data?.attrs?.reason || 'nao-informado').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,60);
                logger.event('warn', 'disconnected', `Conexão WhatsApp fechada: código ${code || 'desconhecido'}; motivo ${reason}.`, code);
                const action = disconnectAction(code,wa.DisconnectReason,Boolean(pairing && qrCount));
                if (action === 'restart') {
                    pairing = null;
                    qrCount = 0;
                    logger.info('Finalizando pareamento; reconectando com a sessão salva.');
                    reconnect(1000);
                } else if (action === 'retry') {
                    logger.info('Reconectando sem descartar o login salvo.');
                    reconnect(retryDelay());
                } else if (action === 'reset') {
                    logger.event('error','session-invalid',error,code);
                    endSession('Falha na sessão ou no pareamento (código '+(code || 'desconhecido')+').', true);
                } else {
                    endSession('O WhatsApp limitou as conexões. Sessão preservada.');
                }
            }
        });
        let lastProgressAt = 0;
        function dispatch(raw,recovered = false) {
            if (stopping || socket !== currentSocket || !raw.key?.id) return;
            const requestId = inbox.key(raw);
            if (processing.has(requestId) || (!recovered && inbox.pending.has(requestId))) return 'duplicadas';
            const normalized = normalizeIncoming(raw,wa.normalizeMessageContent,{botJids:[socket.user?.id,socket.user?.lid,state.creds.me?.id,state.creds.me?.lid],sentMessageKeys,identities});
            if (!normalized) {
                if (recovered) inbox.finish(requestId);
                return 'filtradas';
            }
            normalized.recovered = recovered;
            let persisted = recovered;
            normalized.persist = lane => {
                inbox.admit(requestId,{raw,chatId:normalized.chatId,lane,at:Date.now()});
                persisted = true;
            };
            let attemptedSend = false;
            Object.defineProperty(normalized,'allowProgress',{get() {
                const now = Date.now();
                if (now - lastProgressAt < 4000) return false;
                lastProgressAt = now;
                return true;
            }});
            logger.event('zap', 'incoming', `Mensagem recebida de "${normalized.senderName}" (${normalized.senderId}) no chat ${normalized.chatId} [${normalized.isGroup ? 'GRUPO' : 'PRIVADO'}] | Texto: "${normalized.text}"${normalized.hasMedia ? ` | Anexo: ${normalized.mediaType}` : ''}`);
            const mediaNode = resolveMedia(normalized);
            let mediaPromise;
            normalized.getMedia = (signal,{recoverQuoted=false}={}) => mediaPromise ||= (async () => {
                let node = mediaNode;
                if (!node) return null;
                if (recoverQuoted && !normalized.mediaOnce && !node.url && !node.directPath) {
                    const cached = sentMessages.get({id:normalized.quotedMessageId,remoteJid:normalized.transportJid});
                    const original = cached && !isViewOnce(cached) && wa.normalizeMessageContent(cached)?.[normalized.mediaType+'Message'];
                    if (!original?.viewOnce && (original?.url || original?.directPath)) node = original;
                    else {
                        const recovered = await quotedRecovery.recover(normalized,signal);
                        logger.zap(recovered ? 'WhatsApp devolveu a mídia original citada.' :
                            'WhatsApp não devolveu a mídia original citada no prazo.');
                        if (recovered) node = recovered;
                    }
                    signal?.throwIfAborted();
                }
                if (!node.url && !node.directPath) {
                    if (recoverQuoted && normalized.mediaOnce) {
                        throw mediaError('MEDIA_VIEW_ONCE_UNAVAILABLE','Essa mídia de visualização única foi citada sem o arquivo original. Peça para a pessoa reenviar como mídia normal.');
                    }
                    throw mediaError('MEDIA_PATH_MISSING','O WhatsApp não disponibilizou o arquivo original dessa citação. Peça para reenviar a mídia e use >view na nova mensagem.');
                }
                if (Number(node.fileLength || 0) > config.maxMediaBytes) throw new Error('Anexo acima do limite de mídia.');
                const mediaSignal = signal ? AbortSignal.any([signal,AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000);
                const stream = await wa.downloadContentFromMessage(node,normalized.mediaType,{options:{signal:mediaSignal,timeout:45000}});
                const abort = () => stream.destroy(mediaSignal.reason);
                mediaSignal.addEventListener('abort',abort,{once:true});
                const chunks = [];
                let size = 0;
                try {
                    mediaSignal.throwIfAborted();
                    for await (const chunk of stream) {
                        size += chunk.length;
                        if (size > config.maxMediaBytes) throw new Error('Anexo acima do limite de mídia.');
                        chunks.push(chunk);
                    }
                } finally { mediaSignal.removeEventListener('abort',abort); stream.destroy(); }
                return {buffer:Buffer.concat(chunks),mimetype:node.mimetype || ({image:'image/jpeg',video:'video/mp4',sticker:'image/webp',audio:'audio/ogg'}[normalized.mediaType]),type:normalized.mediaType};
            })();
            const replyKey = normalized.replyJid === normalized.transportJid
                ? raw.key : {...raw.key,remoteJid:normalized.replyJid};
            const quotedReply = replyKey === raw.key ? raw : {...raw,key:replyKey};
            normalized.react = async emoji => {
                try {
                    if (stopping || socket !== currentSocket) return;
                    logger.zap(`Reagindo com "${emoji || 'remover'}" na mensagem ${raw.key.id}`);
                    await withSendDeadline(() => currentSocket.sendMessage(normalized.replyJid,
                        {react:{text:String(emoji || ''),key:replyKey}}), 20000);
                } catch {}
            };
            normalized.delete = async () => {
                try {
                    if (stopping || socket !== currentSocket) return false;
                    logger.zap(`Excluindo mensagem ${raw.key.id} no chat ${normalized.transportJid}`);
                    await currentSocket.sendMessage(normalized.replyJid, {delete:replyKey});
                    return true;
                } catch (err) {
                    logger.warn(`Não foi possível excluir a mensagem: ${err.message}`);
                    return false;
                }
            };
            normalized.startTyping = signal => typing.start(normalized.replyJid,signal);
            let readReceiptAttempted = false;
            const markSending = () => {
                if (attemptedSend) return;
                inbox.markSending(requestId);
                attemptedSend = true;
            };
            if (config.creatorJid) {
                normalized.sendCreatorFeedback = (text, signal) => {
                    const messageId = wa.generateMessageIDV2(currentSocket.user?.id);
                    return sendWithServerAck(currentSocket.ws,messageId,(deadline,started) =>
                        sendLimited(currentSocket,config.creatorJid,{text,linkPreview:null},{
                            messageId,reportOnly:true,beforeSend:() => { markSending(); started(); }
                        },deadline,'notice'),signal);
                };
            }
            normalized.send = async (payload, options = {}) => {
                const targetJid = options.targetJid || payload.targetJid || normalized.replyJid;
                const replyingHere = targetJid === normalized.replyJid || targetJid === normalized.transportJid;
                const sendReply = async content => {
                    if (stopping || socket !== currentSocket) throw new Error('Conexão WhatsApp interrompida; tente novamente após reconectar.');
                    const sendOptions = replyingHere ? {quoted:targetJid === normalized.replyJid ? quotedReply : raw} : {};
                    if (content.audio || content.video || content.document || content.image || content.sticker) {
                        sendOptions.mediaUploadTimeoutMs = 45000;
                    }
                    if (content.stickerAudio) sendOptions.soundStickerSignal = options.signal;
                    sendOptions.beforeSend = () => {
                        options.signal?.throwIfAborted();
                        if (stopping || socket !== currentSocket) throw new Error('Conexão interrompida antes do envio.');
                        if (!options.queueNotice) markSending();
                    };
                    const sent = await sendLimited(currentSocket, targetJid, content, sendOptions, options.signal,
                        options.queueNotice ? 'notice' : options.help ? 'help' : options.stickerDelivery ? 'sticker' : 'normal');
                    if (sent) logger.event('zap', 'outgoing', `Mensagem ${sent.key?.id || "(sem ID)"} entregue ao socket local para ${targetJid}: ${typeof content.text === 'string' ? content.text : Object.keys(content).join(', ')}`);
                    if (sent?.key?.id) {
                        sentMessageKeys.add(`${replyingHere ? normalized.chatId : identities.resolve(targetJid) || targetJid}:${sent.key.id}`);
                        if (sentMessageKeys.size > 2000) sentMessageKeys.delete(sentMessageKeys.values().next().value);
                    }
                    if (!readReceiptAttempted && replyingHere && !stopping && socket === currentSocket) {
                        readReceiptAttempted = true;
                        void Promise.resolve().then(() => currentSocket.readMessages([raw.key])).catch(() => {
                            logger.warn('Resposta enviada, mas não foi possível confirmar a leitura da mensagem.');
                        });
                    }
                    return sent;
                };
                for (const value of Object.values(payload)) if (Buffer.isBuffer(value) && value.length > config.maxMediaBytes) throw new Error('Arquivo acima do limite de envio.');
                if (typeof payload.text === 'string') {
                    const stopTyping = options.queueNotice ? undefined : typing.start(targetJid,options.signal);
                    try { return await sendReply({text:payload.text.slice(0,24000)}); }
                    finally { stopTyping?.(); }
                }
                const cleanPayload = {...payload};
                delete cleanPayload.targetJid;
                if (Buffer.isBuffer(cleanPayload.sticker)) {
                    const sticker = cleanPayload.sticker;
                    cleanPayload.isAnimated = sticker.toString('ascii',12,16) === 'VP8X' && Boolean(sticker[20] & 2);
                }
                return sendReply(cleanPayload);
            };
            processing.add(requestId);
            let defer = false;
            void router.handle(normalized).catch(error => {
                defer = recovered && ['QUEUE_FULL','QUEUE_PAUSED'].includes(error.code);
                if (!defer) logger.event('error','request-failure',error);
            }).finally(() => {
                try {
                    if (persisted && !defer && (attemptedSend || (!stopping && socket === currentSocket))) inbox.finish(requestId);
                } catch (error) { logger.event('error','queue-finalize',error); }
                finally { processing.delete(requestId); }
            });
            return 'aceitas';
        }
        const ciphertext = wa.proto.WebMessageInfo.StubType.CIPHERTEXT;
        currentSocket.ev.on('messages.upsert',event => {
            if (stopping || socket !== currentSocket) return;
            for (const raw of event.messages) {
                incoming.count('upsert');
                const recoveredQuote = quotedRecovery.accept(raw);
                if (event.requestId && recoveredQuote) continue;
                const rejected = incomingKind(raw,ciphertext);
                if (rejected) {
                    incoming.count(rejected);
                    continue;
                }
                if (!isRecentIncoming(event.type,raw)) {
                    incoming.count('fora da janela');
                    continue;
                }
                try { incoming.count(dispatch(raw) || 'filtradas'); }
                catch (error) { logger.event('error','receive-failure',error); }
            }
        });
    }
    const stop = (reason = 'Hikari Zap encerrada.') => stopPromise ||= (async () => {
        halt(reason);
        try {
            await saveChain;
            await saveCreds();
            await flush();
        } catch (error) { logger.event('error','auth-save',error); }
        finally {
            process.removeListener('SIGINT',onSignal);
            process.removeListener('SIGTERM',onSignal);
            process.removeListener('exit',releaseLock);
            process.removeListener('exit',flushIdentities);
            try { identities.flush(); } finally { releaseLock(); }
        }
    })();
    const onSignal = () => stop().finally(() => process.exit(0));
    process.once('SIGINT',onSignal);
    process.once('SIGTERM',onSignal);
    try { await connect(); } catch (error) {
        await stop();
        throw error;
    }
    return {stop,router,finished};
}
module.exports = { start, normalizeIncoming, isRecentIncoming, releaseInitialBuffer, createSentMessageCache, createRecentMediaCache, chatJid };

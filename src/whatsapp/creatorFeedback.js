const {randomUUID} = require('node:crypto');
const {logger, sanitize} = require('../utils/logger');
const {stripPrivateReasoning} = require('../handlers/privateReasoning');
const {verifyCreatorFeedback} = require('../handlers/creatorFeedbackPolicy');

function errorCode(error) {
    return String(error?.output?.statusCode || error?.statusCode || error?.code || error?.name || 'UNKNOWN')
        .replace(/[^a-z0-9_-]/gi,'').slice(0,48);
}

async function sendWithServerAck(ws,messageId,send,signal) {
    const event = 'CB:ack,class:message';
    const deadline = AbortSignal.any([signal,AbortSignal.timeout(15000)].filter(Boolean));
    let onAbort, onAck;
    const confirmation = new Promise(resolve => {
        onAbort = () => resolve({state:'unconfirmed',code:'ACK_TIMEOUT'});
        onAck = ({attrs} = {}) => {
            if (attrs?.id !== messageId) return;
            resolve(attrs.error && attrs.error !== '0'
                ? {state:'rejected',code:errorCode({code:attrs.error})}
                : {state:'confirmed'});
        };
    });
    ws.on(event,onAck);
    deadline.addEventListener('abort',onAbort,{once:true});
    let started = false;
    try {
        deadline.throwIfAborted();
        await send(deadline,() => { started = true; });
        return {...await confirmation,messageId};
    } catch (error) {
        return {state:started ? 'unconfirmed' : 'failed',code:errorCode(error),messageId};
    } finally {
        deadline.removeEventListener('abort',onAbort);
        ws.off(event,onAck);
    }
}

async function notifyCreator(args,ctx,limit) {
    const startedAt = Date.now();
    const traceId = randomUUID();
    const details = {traceId,category:args.category,senderId:ctx.senderId,chatId:ctx.chatId,
        incomingId:ctx.id,chatType:ctx.isGroup ? 'group' : 'private',limit};
    const log = (phase, extra = {}) => logger.event('tool','creator-feedback-' + phase,
        {...details,...extra,elapsedMs:Date.now()-startedAt});
    const message = sanitize(stripPrivateReasoning(args.message)).trim();
    const replyText = value => sanitize(stripPrivateReasoning(value)).trim().slice(0,450);
    log('requested');
    const replies = {
        confirmed:replyText(args.replySuccess),
        failed:replyText(args.replyFailure),
        limited:replyText(args.replyLimited),
        unconfirmed:replyText(args.replyUnconfirmed)
    };
    if (Object.values(replies).some(text=>!text)) {
        log('result',{state:'rejected',code:'INVALID_REPLY_DRAFT'});
        return {ok:false,error:'Nenhum recado foi enviado. Monte os quatro textos de resposta pública antes de tentar encaminhar.'};
    }
    const verdict = await verifyCreatorFeedback(ctx.currentRequest,args,ctx.reviewCreatorFeedback);
    let outcome = {state:'failed',code:'UNAVAILABLE'};
    try {
        if (verdict.state !== 'authorized') outcome = {state:'blocked',code:verdict.state};
        else if (!message) outcome = {state:'failed',code:'EMPTY_MESSAGE'};
        else if (limit > 0 && ctx.sendCreatorFeedback) {
            const quota = ctx.store.reserveCreatorFeedback(ctx,limit,startedAt);
            details.usedToday = quota.used;
            details.day = quota.day;
            if (quota.state === 'duplicate') {
                log('result',{state:'duplicate'});
                ctx.toolReplySent = true;
                return {ok:false,state:'duplicate',userNotified:false};
            }
            if (quota.state === 'limited') outcome = {state:'limited',code:'DAILY_LIMIT'};
            else {
                log('reserved');
                const header = {bug:'Relato de erro',suggestion:'Sugestão de recurso',message:'Recado ao criador'}[args.category];
                outcome = await ctx.sendCreatorFeedback(header + ' · ' + traceId + '\n\n' + message,ctx.signal);
            }
        }
    } catch (error) {
        outcome = {state:'failed',code:errorCode(error)};
    }
    log('result',outcome);
    const success = outcome.state === 'confirmed';
    const reply = replyText(verdict.reply) || replies[outcome.state] || replies.failed;
    ctx.toolReplySent = true;
    try {
        const sent = await ctx.send({text:reply});
        log('reply',{state:sent?.key?.id ? 'socket-accepted' : 'unconfirmed',replyId:sent?.key?.id});
        return {ok:success,state:outcome.state,userNotified:Boolean(sent?.key?.id)};
    } catch (error) {
        log('reply',{state:'failed',code:errorCode(error)});
        return {ok:success,state:outcome.state,userNotified:false};
    }
}

module.exports = {notifyCreator,sendWithServerAck};

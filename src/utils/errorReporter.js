const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const codeReasons = {
    AI_UNAVAILABLE:'Nenhum destino de IA elegível respondeu dentro do orçamento.',
    EMPTY_RESPONSE:'O provedor retornou uma resposta vazia.',
    MEDIA_PROCESS_FAILED:'O processamento de mídia falhou.',
    MEDIA_UPLOAD_FAILED:'O envio da mídia preparada falhou.',
    MEDIA_TIMEOUT:'O processamento de mídia excedeu o tempo limite.',
    MEDIA_FORMAT:'O formato de mídia ficou inválido ou incompatível.',
    MEDIA_UNAVAILABLE:'O recurso ou provedor de mídia está indisponível.',
    MEDIA_NO_FILE:'O provedor não retornou o arquivo solicitado.',
    MEDIA_TOO_LARGE:'A mídia ultrapassou o limite da operação.',
    MEDIA_RATE_LIMIT:'O provedor de mídia limitou as requisições.',
    MEDIA_ANONYMOUS_LIMIT:'O provedor de mídia limitou o acesso anônimo.',
    MEDIA_IG_LOGIN_REQUIRED:'O Instagram recusou o acesso à mídia.',
    MEDIA_RESTRICTED:'O provedor restringiu o acesso à mídia.',
    MEDIA_BAD_URL:'O link não é compatível com o recurso.',
    MEDIA_PATH_MISSING:'O WhatsApp não disponibilizou a mídia citada.',
    MEDIA_VIEW_ONCE_UNAVAILABLE:'A mídia de visualização única está indisponível.',
    MEDIA_SELECTION_EXPIRED:'A seleção de mídia expirou.',
    MEDIA_SELECTION_INVALID:'A seleção de mídia não corresponde à lista.',
    STICKER_SIZE:'A figurinha excedeu o limite de tamanho.',
    STICKER_SOUND_INPUT:'O comando precisa de um vídeo com som.',
    STICKER_SOUND_ANIMATION:'O vídeo não pôde ser convertido em figurinha animada.',
    STICKER_SOUND_NO_AUDIO:'O vídeo não forneceu uma faixa de áudio utilizável.',
    QUEUE_TIMEOUT:'O pedido excedeu o tempo de processamento.',
    QUEUE_EXPIRED:'O pedido excedeu o tempo de espera na fila.',
    QUEUE_FULL:'A fila de pedidos está cheia.',
    QUEUE_PAUSED:'O atendimento está pausado.',
    QUEUE_CANCELLED:'O pedido foi cancelado.',
    SEND_QUEUE_FULL:'A fila de envios está cheia.',
    WA_SEND_TIMEOUT:'O transporte do WhatsApp excedeu o tempo de envio.',
    WA_AUTH_INVALID:'A sessão local está inválida.',
    ECONNABORTED:'A conexão foi interrompida ou excedeu o tempo limite.',
    ECONNRESET:'O destino encerrou a conexão.',
    ECONNREFUSED:'O destino recusou a conexão.',
    ETIMEDOUT:'A requisição excedeu o tempo limite.',
    ENOTFOUND:'O endereço do serviço não foi resolvido.',
    EAI_AGAIN:'A resolução do endereço falhou temporariamente.',
    ENOENT:'O arquivo ou executável necessário não foi encontrado.',
    EACCES:'A operação falhou por falta de permissão.',
    EPERM:'O sistema recusou a operação.',
    ENOSPC:'O armazenamento está sem espaço.',
    EROFS:'O armazenamento está somente para leitura.'
};

const operations = {
    'auth-save':'gravar a sessão do WhatsApp',
    'fatal':'iniciar ou manter o processo',
    'managed-service':'iniciar pelo supervisor configurado',
    'session-invalid':'autenticar a sessão do WhatsApp',
    'pairing-failure':'parear o dispositivo com o WhatsApp',
    'queue-recovery':'recuperar pedidos persistidos',
    'queue-finalize':'finalizar um pedido na fila',
    'receive-failure':'receber uma mensagem do WhatsApp',
    'reconnect-failure':'reconectar ao WhatsApp',
    'request-failure':'processar um pedido'
};

const httpReasons = {
    400:'O destino recusou os parâmetros da requisição.',
    401:'A credencial não foi aceita pelo destino.',
    403:'O destino recusou autorização para a operação.',
    404:'O destino não encontrou o recurso solicitado.',
    429:'O destino limitou a frequência ou a cota de requisições.',
    503:'O serviço está temporariamente indisponível.'
};

const errorTypes = new Set([
    'Error','AggregateError','AxiosError','AbortError','Boom','RangeError',
    'ReferenceError','SyntaxError','TimeoutError','TypeError','URIError'
]);

function safeStack(stack, root) {
    if (typeof stack !== 'string') return [];
    const prefix = path.resolve(root) + path.sep;
    const frames = [];
    for (const line of stack.split('\n')) {
        if (!/^\s+at\s/.test(line)) continue;
        const start = line.indexOf(prefix);
        if (start < 0) continue;
        const match = /^((?:src[\\/][\w.\\/ -]+\.js|index\.js)):(\d{1,7}):(\d{1,5})\)?$/.exec(line.slice(start + prefix.length));
        if (!match) continue;
        const file = match[1].replaceAll('\\','/');
        if (file.includes('..') || ['src/utils/errorReporter.js','src/utils/logger.js','src/utils/logPolicy.js'].includes(file)) continue;
        frames.push(file+':'+match[2]+':'+match[3]);
        if (frames.length === 4) break;
    }
    return frames;
}

function makeRecord({category,event,args,status}, root, now) {
    const error = args.find(value=>value instanceof Error);
    const code = Object.hasOwn(codeReasons,error?.code) ? error.code : undefined;
    const rawStatus = status ?? error?.response?.status ?? error?.output?.statusCode ?? error?.statusCode;
    const http = /^\d{3}$/.test(String(rawStatus)) && Number(rawStatus) >= 400 && Number(rawStatus) <= 599
        ? Number(rawStatus) : undefined;
    const frames = safeStack(error?.stack,root);
    const callers = safeStack(new Error().stack,root);
    const operation = Object.hasOwn(operations,event) ? operations[event] : 'executar uma rotina do bot';
    return {
        id:randomUUID(), time:new Date(now()).toISOString(), level:'ERROR', category,
        event:Object.hasOwn(operations,event) ? event : 'error',
        operation, type:errorTypes.has(error?.name) ? error.name : 'Error', code, http,
        reason:code ? codeReasons[code] : http ? httpReasons[http] || 'O serviço retornou uma falha HTTP.' : 'O código deste erro não foi reconhecido.',
        origin:callers[0] || frames[0], frames
    };
}

function createErrorReporter({root,directory,maxBytes=1048576,files=5,notifyIntervalMs=60000,now=Date.now,onFailure=()=>{}}) {
    let notifier, notifying = false, nextAlertAt = 0, nextWarningAt = 0;
    const target = index => path.join(directory,'log-err-'+String(index).padStart(2,'0')+'.log');
    const warn = kind => {
        if (now() < nextWarningAt) return;
        nextWarningAt = now() + notifyIntervalMs;
        onFailure(kind);
    };
    function persist(record) {
        fs.mkdirSync(directory,{recursive:true,mode:0o700});
        const line = JSON.stringify(record)+'\n';
        const current = target(0);
        const stat = fs.lstatSync(current,{throwIfNoEntry:false});
        if (stat && !stat.isFile()) throw new Error('Caminho de log inválido.');
        if (stat && stat.size + Buffer.byteLength(line) > maxBytes) {
            for (let index=files-1;index>0;index--) {
                const prior = target(index-1);
                if (fs.existsSync(prior)) fs.renameSync(prior,target(index));
            }
        }
        const {O_APPEND,O_CREAT,O_NOFOLLOW,O_WRONLY} = fs.constants;
        const descriptor = fs.openSync(current,O_APPEND|O_CREAT|O_WRONLY|(O_NOFOLLOW||0),0o600);
        try { fs.writeFileSync(descriptor,line); }
        finally { fs.closeSync(descriptor); }
    }
    return {
        setNotifier(send) {
            notifier = send;
            return () => { if (notifier === send) notifier = undefined; };
        },
        capture(details) {
            const record = makeRecord(details,root,now);
            try { persist(record); }
            catch { warn('file'); }
            if (notifier && !notifying && now() >= nextAlertAt) {
                const send = notifier;
                notifying = true;
                nextAlertAt = now() + notifyIntervalMs;
                void Promise.resolve().then(()=>send(record))
                    .catch(()=>warn('notification')).finally(()=>{ notifying = false; });
            }
            return record;
        }
    };
}

function formatOwnerAlert(record) {
    return [
        '*Erro no HikariZap*',
        'ID: '+record.id,
        'Horário (UTC): '+record.time,
        'Operação: '+record.operation,
        'Motivo: '+record.reason,
        'Tipo: '+[record.type,record.code,record.http && 'HTTP '+record.http].filter(Boolean).join(' · '),
        record.origin && 'Origem: '+record.origin
    ].filter(Boolean).join('\n');
}

module.exports = {createErrorReporter,formatOwnerAlert};

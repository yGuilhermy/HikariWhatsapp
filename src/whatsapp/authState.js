const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {acquireSessionLock} = require('./runtime');

async function openAuthState(directory, {initAuthCreds, BufferJSON, proto}) {
    let writeChain = Promise.resolve();

    const filePath = file => path.join(directory,file.replaceAll('/','__').replaceAll(':','-'));

    async function read(file) {
        try {
            return JSON.parse(await fs.readFile(filePath(file),'utf8'),BufferJSON.reviver);
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    async function write(file,data) {
        const target = filePath(file);
        if (data == null) {
            await fs.rm(target,{force:true});
            return;
        }
        const temp = target + '.' + randomUUID() + '.tmp';
        try {
            const fd = await fs.open(temp,'wx',0o600);
            try {
                await fd.writeFile(JSON.stringify(data,BufferJSON.replacer));
                await fd.sync();
            } finally { await fd.close(); }
            await fs.rename(temp,target);
        } finally {
            await fs.rm(temp,{force:true});
        }
    }

    function serialize(operation) {
        const result = writeChain.then(operation);
        writeChain = result.catch(() => {});
        return result;
    }

    let creds;
    try {
        creds = await read('creds.json');
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw invalidAuth();
    }
    if (creds !== null && (!creds?.noiseKey?.private || !creds?.signedIdentityKey?.private)) throw invalidAuth();
    creds ||= initAuthCreds();
    return {
        state:{
            creds,
            keys:{
                async get(type,ids) {
                    await writeChain;
                    const pairs = await Promise.all(ids.map(async id => {
                        const data = await read(type+'-'+id+'.json');
                        return [id, data && type === 'app-state-sync-key'
                            ? proto.Message.AppStateSyncKeyData.fromObject(data) : data];
                    }));
                    return Object.fromEntries(pairs);
                },
                set(data) {
                    return serialize(async () => {
                        for (const [type,items] of Object.entries(data)) {
                            await Promise.all(Object.entries(items).map(([id,value])=>write(type+'-'+id+'.json',value)));
                        }
                    });
                }
            }
        },
        saveCreds:()=>serialize(()=>write('creds.json',creds)),
        flush:()=>writeChain
    };
}
function invalidAuth() {
    return Object.assign(new Error('Sessão WhatsApp local inválida.'),{code:'WA_AUTH_INVALID'});
}

async function resetLocalSession(authDir, dataDir) {
    const release = acquireSessionLock(authDir);
    try {
        // Pending messages belong to the previous linked device.
        const inboxDir = path.join(dataDir,'pending-requests');
        const pending = await fs.readdir(inboxDir,{withFileTypes:true}).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        for (const entry of pending) {
            if (entry.isFile() && /^[a-f0-9]{64}\.(pending|sending|tmp)$/.test(entry.name)) {
                await fs.unlink(path.join(inboxDir,entry.name));
            }
        }
        for (const entry of await fs.readdir(authDir,{withFileTypes:true})) {
            if (entry.isFile() && /^(?:creds|(?:pre-key|session|sender-key|app-state-sync-key|app-state-sync-version|lid-mapping|device-list|tctoken|identity-key)-.+)\.json(?:\.[a-f0-9-]+\.tmp)?$/.test(entry.name)) {
                await fs.unlink(path.join(authDir,entry.name));
            }
        }
    } finally {
        release();
    }
}

module.exports={openAuthState,resetLocalSession};

const fs = require('node:fs');
const path = require('node:path');

function prepareEnvironment() {
    process.chdir(__dirname);
    require('dotenv').config({path:path.join(__dirname,'.env')});
    const localPython = path.join(__dirname,'.venv',process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    if (fs.existsSync(localPython) && (!process.env.PYTHON_PATH || !fs.existsSync(process.env.PYTHON_PATH))) {
        process.env.PYTHON_PATH = localPython;
    }
}

if (require.main === module) {
    const startedBySupervisor = Boolean(process.env.INVOCATION_ID) || process.env.HIKARI_TMUX_SUPERVISOR === '1';
    prepareEnvironment();
    const {logger} = require('./src/utils/logger');
    process.on('uncaughtExceptionMonitor', error=>logger.event('error','fatal',error));
    const config = require('./src/config');
    const {validateConfiguration} = require('./src/config/validate');
    const report = validateConfiguration(config);
    config.capabilities = report.capabilities;
    for (const warning of report.warnings) logger.warn(warning);
    if (process.env.WHATSAPP_SUPERVISED_ONLY === 'true' && !startedBySupervisor) {
        logger.event('error','managed-service');
        process.exitCode = 1;
    } else if (report.errors.length) {
        for (const error of report.errors) logger.error(error);
        logger.event('error', 'fatal', 'Corrija as variáveis indicadas no .env antes de conectar. Nenhuma tentativa de login foi feita.');
        process.exitCode = 1;
    } else {
        logger.event('system', 'starting', 'Hikari Zap: configuração carregada; iniciando conexão.');
        const {start} = require('./src/whatsapp/client');
        const {runLogin} = require('./src/whatsapp/login');
        const {resetLocalSession} = require('./src/whatsapp/authState');
        runLogin({start,reset:()=>resetLocalSession(config.authDir,config.dataDir)}).catch(error => {
            logger.event('error', 'fatal', error);
            process.exit(1);
        });
    }
}
module.exports = {prepareEnvironment};

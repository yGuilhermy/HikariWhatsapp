const config = require('../config');

const sections = [
    ['🔍 BUSCA & UTILITÁRIOS', [
        ['ia_chat <pergunta>', 'Respondo à pergunta em texto.'],
        ['pesquisa <assunto>', 'Pesquiso na internet.'],
        ['steam <jogo>', 'Consulto preço e detalhes de um jogo na Steam.'],
        ['moeda <valor> <de> <para>', 'Converto moedas, como 10 USD BRL.'],
        ['anime', 'Tento identificar um anime por imagem anexada, citada ou por link direto da imagem.']
    ]],
    ['🎬 MÍDIA & DOWNLOADS', [
        ['view', 'Reenvio uma mensagem ou mídia disponível que você citar.'],
        ['musica <nome e artista>', 'Busco músicas no Deezer (MP3 ou FLAC). Escolha respondendo à lista com o número ou usando {prefix}musica #1.', 'deezer'],
        ['baixar_video <link>', 'Baixo vídeos do YouTube (incluindo Shorts), Instagram, TikTok e X (Twitter).', 'download'],
        ['baixar_audio <link>', 'Extraio o áudio de um vídeo das mesmas plataformas.', 'download'],
        ['buscar_jogo <nome>', 'Busco jogos nos catálogos e mostro até cinco resultados.'],
        ['torrent <nome ou número>', 'Busco pelo nome ou envio o arquivo de um resultado escolhido.'],
        ['imagem <descrição>', 'Gero uma imagem com base na descrição.'],
        ['sticker [nome]', 'Transformo foto, GIF ou vídeo em figurinha. Também aceita {prefix}figurinha [nome]. Anexe ou cite a mídia.'],
        ['sticker_som [nome]', 'Crio uma figurinha experimental com até 10 segundos do som de um vídeo. Anexe ou cite um vídeo com áudio.', 'soundStickersEnabled'],
        ['toimg', 'Responda a uma figurinha para receber PNG se estática ou GIF se animada. Também aceita {prefix}sticker2image.']
    ]],
    ['🎙️ VOZ & TRANSCRIÇÃO', [
        ['falar <texto>', 'Leio o texto em voz alta.', 'voice'],
        ['transcrever', 'Envio a transcrição em texto. Use {prefix}transcrever com áudio anexado ou citado.', 'transcription'],
        ['audio <pergunta>', 'Respondo à pergunta em nota de voz. Também pode começar a pergunta com um ponto.', 'voice']
    ]]
];

function renderPublicCommands({forPrompt = false} = {}) {
    const prefix = config.prefix || '>';
    const isEnabled = flag => !flag || (flag === 'soundStickersEnabled'
        ? config.soundStickersEnabled
        : config.capabilities?.[flag]);
    return sections.flatMap(([heading, commands]) => {
        const rows = commands.filter(([, , flag]) => !forPrompt || isEnabled(flag))
            .map(([syntax, description]) => {
                const command = prefix + syntax;
                const label = forPrompt ? command : '\x60' + command + '\x60';
                return '• ' + label + ' — ' + description.replaceAll('{prefix}', prefix);
            });
        return rows.length ? [(forPrompt ? '' : '*' + heading + '*\n') + rows.join('\n')] : [];
    });
}

module.exports = {renderPublicCommands};

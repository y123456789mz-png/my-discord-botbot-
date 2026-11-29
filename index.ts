import {
    Client,
    GatewayIntentBits,
    VoiceBasedChannel,
    SlashCommandBuilder,
    REST,
    Routes,
    ChatInputCommandInteraction
} from 'discord.js';
import {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    StreamType,
    AudioPlayerStatus,
    getVoiceConnection,
    VoiceConnection,
    EndBehaviorType
} from '@discordjs/voice';
import { EdgeTTS } from 'node-edge-tts';
import Groq from 'groq-sdk';
import http from 'http';
import { existsSync, unlinkSync, statSync, createWriteStream, createReadStream } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import 'dotenv/config';

try {
    require('libsodium-wrappers');
} catch {
    console.log('libsodium fallback loading.');
}

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

const MODEL_ID = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const STT_MODEL_ID = 'whisper-large-v3-turbo';
const MAX_HISTORY_MESSAGES = 8;
const AUDIO_FILE = join(process.cwd(), 'hey.mp3');

// --- إعدادات التقاط الصوت وكلمات النداء ---
const MIN_AUDIO_BYTES = 1600;
const SILENCE_DURATION_MS = 1200;
const WAKE_WORDS_AR = ['جوسر', 'صديق'];
const WAKE_WORDS_EN = ['joeser', 'friend'];

type BilingualCode = 'ar' | 'en';

interface BilingualConfig {
    label: string;
    sttLang: 'ar' | 'en';
    ttsVoice: string;
    ttsLang: string;
    systemInstruction: string;
    ackReply: string;
}

const BILINGUAL_LANGUAGES: Record<BilingualCode, BilingualConfig> = {
    ar: {
        label: 'العربية',
        sttLang: 'ar',
        ttsVoice: 'ar-SA-HamedNeural',
        ttsLang: 'ar-SA',
        systemInstruction:
            'تحدث بالعربية الطبيعية فقط دون أن تقول أبداً إنك ذكاء اصطناعي أو برنامج أو لا تأكل ولا تشرب. رد بجملة أو جملتين قصيرتين وسريعتين.',
        ackReply: 'تمام، حولنا للعربي.'
    },
    en: {
        label: 'English',
        sttLang: 'en',
        ttsVoice: 'en-US-GuyNeural',
        ttsLang: 'en-US',
        systemInstruction:
            'Speak in natural English only without ever saying you are an AI, bot, or do not eat or drink. Keep replies to one or two short, snappy sentences.',
        ackReply: 'Got it, switched to English.'
    }
};

const channelLanguageCodes = new Map<string, BilingualCode>();

function getChannelLanguageCode(channelId: string): BilingualCode {
    return channelLanguageCodes.get(channelId) || 'ar';
}

function getChannelLanguageConfig(channelId: string): BilingualConfig {
    return BILINGUAL_LANGUAGES[getChannelLanguageCode(channelId)];
}

function detectBilingualSwitch(text: string): BilingualCode | null {
    const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase();

    const wantsEnglish =
        /(?:انجليز|انقليز|إنجليز|english)/i.test(normalized) &&
        (/(?:تحويل|حول|غير|تغيير|بدل|تكلم|تحدث|احك|قل|رد|switch|change|speak|talk)/i.test(normalized) ||
            normalized.length <= 35);

    if (wantsEnglish) return 'en';

    const wantsArabic =
        /(?:عرب|عربي|بالعربي|arabic)/i.test(normalized) &&
        (/(?:تحويل|حول|غير|تغيير|بدل|تكلم|تحدث|احك|قل|رد|ارجع|رجع|switch|change|speak|talk)/i.test(normalized) ||
            normalized.length <= 35);

    if (wantsArabic) return 'ar';

    return null;
}

function buildSystemPrompt(channelId: string): string {
    const cfg = getChannelLanguageConfig(channelId);
    return (
        'أنت رفيق سوالف سريع وخفيف الظل في روم صوتي ديسكورد. ' +
        cfg.systemInstruction
    );
}

// --- 1. بوابة HTTP لـ Render ---
const port = Number(process.env.PORT || 3000);
http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('AI Bot is online.');
}).listen(port, '0.0.0.0', () => {
    console.log(`Health server listening on port ${port}`);
});

// --- 2. إعداد Groq والذاكرة المؤقتة لكل قناة ---
const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY
});

type ChatRole = 'user' | 'assistant';

interface MemoryEntry {
    role: ChatRole;
    content: string;
}

const channelMemories = new Map<string, MemoryEntry[]>();

function getChannelMemory(channelId: string): MemoryEntry[] {
    let history = channelMemories.get(channelId);
    if (!history) {
        history = [];
        channelMemories.set(channelId, history);
    }
    return history;
}

function saveToMemory(channelId: string, prompt: string, reply: string): void {
    const history = getChannelMemory(channelId);
    history.push({ role: 'user', content: prompt });
    history.push({ role: 'assistant', content: reply });

    while (history.length > MAX_HISTORY_MESSAGES) {
        history.shift();
    }
}

async function askAI(prompt: string, channelId: string): Promise<string> {
    if (!process.env.GROQ_API_KEY) {
        return 'GROQ_API_KEY غير مضبوط في متغيرات البيئة.';
    }

    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
        return 'يرجى كتابة نص السؤال.';
    }

    const switchedLang = detectBilingualSwitch(cleanPrompt);
    if (switchedLang) {
        channelLanguageCodes.set(channelId, switchedLang);
        const ack = BILINGUAL_LANGUAGES[switchedLang].ackReply;
        saveToMemory(channelId, cleanPrompt, ack);
        return ack;
    }

    const history = getChannelMemory(channelId);
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: buildSystemPrompt(channelId) },
        ...history,
        { role: 'user', content: cleanPrompt }
    ];

    const completion = await groq.chat.completions.create({
        model: MODEL_ID,
        messages,
        temperature: 0.8,
        max_completion_tokens: 220,
        top_p: 1,
        reasoning_effort: 'low',
        stream: false
    });

    const reply = (completion.choices?.[0]?.message?.content || '').trim();
    if (!reply) {
        return getChannelLanguageCode(channelId) === 'en' ? 'Yeah, what next?' : 'تمام، وش بعد؟';
    }

    saveToMemory(channelId, cleanPrompt, reply);
    return reply;
}

// --- 3. تحويل الصوت إلى نص حسب النمط الحالي للقناة ---
async function transcribeAudioFile(filePath: string, channelId: string): Promise<string> {
    const cfg = getChannelLanguageConfig(channelId);
    const transcription = await groq.audio.transcriptions.create({
        file: createReadStream(filePath),
        model: STT_MODEL_ID,
        language: cfg.sttLang,
        temperature: 0.0
    });
    return (transcription?.text || '').replace(/\s+/g, ' ').trim();
}

function isHallucination(text: string): boolean {
    const normalized = text
        .replace(/[.،!؟?…]+$/g, '')
        .trim()
        .toLowerCase();

    const blockedPhrases = [
        'نانسي',
        'قنقر',
        'تقانقور',
        'ترجمة نانسي قنقر',
        'شكرا',
        'شكراً',
        'شكرا لكم',
        'شكراً لكم',
        'مرحبا',
        'مرحباً',
        'اشترك في القناة',
        'لا تنس الاشتراك',
        'شكرا للمشاهدة',
        'subtitle',
        'subtitles',
        'thank you'
    ];

    return blockedPhrases.includes(normalized);
}

function extractPromptIfTriggered(spokenText: string, channelId: string): string | null {
    const rawText = spokenText.replace(/\s+/g, ' ').trim();
    if (!rawText || isHallucination(rawText)) {
        return null;
    }

    if (!/[\u0600-\u06FFa-zA-Z]/.test(rawText)) {
        return null;
    }

    const mode = getChannelLanguageCode(channelId);
    const fallbackGreeting = mode === 'en' ? 'Hey, what is up?' : 'هلا، سم؟';
    const activeWakeWords = mode === 'en' ? [...WAKE_WORDS_EN, ...WAKE_WORDS_AR] : [...WAKE_WORDS_AR, ...WAKE_WORDS_EN];

    if (!activeWakeWords.length) {
        return rawText;
    }

    const escapedWords = activeWakeWords.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const wakePattern = new RegExp(
        `(?:^|[\\s،,.:!?؟!-]+)(?:يا\\s+|hey\\s+)?(?:${escapedWords.join('|')})(?=$|[\\s،,.:!?؟!-]+)`,
        'i'
    );

    if (!wakePattern.test(rawText)) {
        return null;
    }

    const cleanedPrompt = rawText
        .replace(
            new RegExp(
                `(?:^|[\\s،,.:!?؟!-]+)(?:يا\\s+|hey\\s+)?(?:${escapedWords.join('|')})(?=$|[\\s،,.:!?؟!-]+)`,
                'gi'
            ),
            ' '
        )
        .replace(/\s+/g, ' ')
        .trim();

    return cleanedPrompt || fallbackGreeting;
}

// --- 4. تنظيف النص للشات (مع إيموجيات) وللصوت (بدون إيموجيات نهائياً) ---
function stripEmojis(text: string): string {
    return text
        .replace(/\p{Extended_Pictographic}/gu, '')
        .replace(/[\u200D\uFE0F]/g, '')
        .replace(/[*_`#>-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatChatReplyWithEmojis(text: string): string {
    const clean = text.trim();
    if (!clean) return clean;
    if (/\p{Extended_Pictographic}/u.test(clean)) return clean;
    return `${clean} 😄`;
}

async function synthesizeSpeechFile(text: string, channelId: string): Promise<string | null> {
    const cleanText = stripEmojis(text).slice(0, 450);

    if (!cleanText) return null;

    const cfg = getChannelLanguageConfig(channelId);
    const outPath = join(tmpdir(), `tts-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`);

    try {
        const tts = new EdgeTTS({
            voice: cfg.ttsVoice,
            lang: cfg.ttsLang,
            outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
        });

        await tts.ttsPromise(cleanText, outPath);
        if (!existsSync(outPath)) {
            console.error('EdgeTTS لم ينشئ ملف الصوت:', outPath);
            return null;
        }
        return outPath;
    } catch (err: any) {
        console.error('EdgeTTS error:', err?.message || err);
        return null;
    }
}

function playAudioFile(connection: VoiceConnection, filePath: string, deleteAfter = false): void {
    try {
        if (!existsSync(filePath)) {
            console.error(`ملف الصوت غير موجود: ${filePath}`);
            return;
        }

        const player = createAudioPlayer();
        const resource = createAudioResource(filePath, {
            inputType: StreamType.Arbitrary,
            inlineVolume: true
        });

        if (resource.volume) {
            resource.volume.setVolume(1.0);
        }

        connection.subscribe(player);
        connection.setSpeaking(true);
        player.play(resource);

        const cleanup = () => {
            connection.setSpeaking(false);
            if (deleteAfter && existsSync(filePath)) {
                try {
                    unlinkSync(filePath);
                } catch {}
            }
        };

        player.on(AudioPlayerStatus.Idle, cleanup);
        player.on('error', (err) => {
            cleanup();
            console.error('خطأ في مشغل الصوت:', err.message);
        });
    } catch (err) {
        console.error('فشل تشغيل الصوت:', err);
    }
}

async function speakInVoiceChannel(guildId: string, text: string, channelId: string): Promise<boolean> {
    const connection = getVoiceConnection(guildId);
    if (!connection) {
        console.warn('لا يوجد اتصال صوتي نشط للسيرفر:', guildId);
        return false;
    }

    const ttsFile = await synthesizeSpeechFile(text, channelId);
    if (!ttsFile) {
        console.warn('فشل توليد ملف TTS للنص:', text.slice(0, 80));
        return false;
    }

    playAudioFile(connection, ttsFile, true);
    return true;
}

// --- 5. تغليف حزم Opus الخام داخل حاوية OGG بدون مكتبات إضافية ---
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = i << 24;
        for (let j = 0; j < 8; j++) {
            r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
        }
        table[i] = r >>> 0;
    }
    return table;
})();

function computeOggCrc(buffer: Buffer): number {
    let crc = 0;
    for (let i = 0; i < buffer.length; i++) {
        crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buffer[i]) & 0xff]) >>> 0;
    }
    return crc >>> 0;
}

function buildOggPage(
    packets: Buffer[],
    serialNumber: number,
    pageSequence: number,
    granulePos: bigint,
    headerType: number
): Buffer {
    const lacing: number[] = [];
    let payloadSize = 0;

    for (const pkt of packets) {
        payloadSize += pkt.length;
        let rem = pkt.length;
        while (rem >= 255) {
            lacing.push(255);
            rem -= 255;
        }
        lacing.push(rem);
    }

    const headerLen = 27 + lacing.length;
    const page = Buffer.alloc(headerLen + payloadSize);

    page.write('OggS', 0, 'ascii');
    page.writeUInt8(0, 4);
    page.writeUInt8(headerType, 5);
    page.writeBigInt64LE(granulePos, 6);
    page.writeUInt32LE(serialNumber >>> 0, 14);
    page.writeUInt32LE(pageSequence >>> 0, 18);
    page.writeUInt32LE(0, 22);
    page.writeUInt8(lacing.length, 26);

    for (let i = 0; i < lacing.length; i++) {
        page.writeUInt8(lacing[i], 27 + i);
    }

    let offset = headerLen;
    for (const pkt of packets) {
        pkt.copy(page, offset);
        offset += pkt.length;
    }

    const crc = computeOggCrc(page);
    page.writeUInt32LE(crc, 22);
    return page;
}

function createOpusHeadPacket(channels = 2, sampleRate = 48000, preSkip = 0): Buffer {
    const buf = Buffer.alloc(19);
    buf.write('OpusHead', 0, 'ascii');
    buf.writeUInt8(1, 8);
    buf.writeUInt8(channels, 9);
    buf.writeUInt16LE(preSkip, 10);
    buf.writeUInt32LE(sampleRate, 12);
    buf.writeInt16LE(0, 16);
    buf.writeUInt8(0, 18);
    return buf;
}

function createOpusTagsPacket(vendor = 'discord-bot'): Buffer {
    const vendorBuf = Buffer.from(vendor, 'utf8');
    const buf = Buffer.alloc(8 + 4 + vendorBuf.length + 4);
    buf.write('OpusTags', 0, 'ascii');
    buf.writeUInt32LE(vendorBuf.length, 8);
    vendorBuf.copy(buf, 12);
    buf.writeUInt32LE(0, 12 + vendorBuf.length);
    return buf;
}

function createOggOpusMuxerStream(targetWriteStream: Writable): Writable {
    const serialNumber = Math.floor(Math.random() * 0xffffffff) >>> 0;
    let pageSeq = 0;
    let granulePos = 0n;
    let pendingPackets: Buffer[] = [];
    let initialized = false;

    const ensureHeaders = () => {
        if (initialized) return;
        initialized = true;
        const bosPage = buildOggPage([createOpusHeadPacket(2, 48000, 0)], serialNumber, pageSeq++, 0n, 0x02);
        const tagsPage = buildOggPage([createOpusTagsPacket()], serialNumber, pageSeq++, 0n, 0x00);
        targetWriteStream.write(bosPage);
        targetWriteStream.write(tagsPage);
    };

    const flushPackets = (isEnd = false) => {
        if (!initialized) ensureHeaders();
        if (pendingPackets.length > 0) {
            const page = buildOggPage(
                pendingPackets,
                serialNumber,
                pageSeq++,
                granulePos,
                isEnd ? 0x04 : 0x00
            );
            targetWriteStream.write(page);
            pendingPackets = [];
        } else if (isEnd) {
            const eosPage = buildOggPage([], serialNumber, pageSeq++, granulePos, 0x04);
            targetWriteStream.write(eosPage);
        }
    };

    return new Writable({
        write(chunk: Buffer, _encoding, callback) {
            try {
                ensureHeaders();
                if (chunk && chunk.length > 0) {
                    granulePos += 960n;
                    pendingPackets.push(Buffer.from(chunk));
                    if (pendingPackets.length >= 10) {
                        flushPackets(false);
                    }
                }
                callback();
            } catch (err: any) {
                callback(err);
            }
        },
        final(callback) {
            try {
                flushPackets(true);
                targetWriteStream.end();
                callback();
            } catch (err: any) {
                callback(err);
            }
        }
    });
}

// --- 6. الاستماع لصوت المستخدم في الروم الصوتية والرد صوتياً فقط ---
const activeUserCapture = new Set<string>();

function attachVoiceListener(connection: VoiceConnection, textChannelId: string): void {
    const receiver = connection.receiver;

    receiver.speaking.on('start', (userId) => {
        if (activeUserCapture.has(userId)) {
            return;
        }
        activeUserCapture.add(userId);
        console.log(`Speaking start detected for user: ${userId}`);

        const opusStream = receiver.subscribe(userId, {
            end: {
                behavior: EndBehaviorType.AfterSilence,
                duration: SILENCE_DURATION_MS
            }
        });
        opusStream.setMaxListeners(20);

        const oggFilePath = join(tmpdir(), `in-${userId}-${Date.now()}.ogg`);
        const fileWriteStream = createWriteStream(oggFilePath);
        const muxerStream = createOggOpusMuxerStream(fileWriteStream);

        pipeline(opusStream, muxerStream)
            .then(async () => {
                await new Promise<void>((resolve, reject) => {
                    if (fileWriteStream.writableFinished) return resolve();
                    fileWriteStream.once('finish', resolve);
                    fileWriteStream.once('error', reject);
                });

                try {
                    const fileSize = existsSync(oggFilePath) ? statSync(oggFilePath).size : 0;
                    if (fileSize < MIN_AUDIO_BYTES) {
                        console.log(`Ignored short/noisy audio clip (${fileSize} bytes).`);
                        return;
                    }

                    const spokenText = await transcribeAudioFile(oggFilePath, textChannelId);
                    console.log('Transcribed speech:', spokenText);

                    const prompt = extractPromptIfTriggered(spokenText, textChannelId);
                    if (!prompt) {
                        return;
                    }

                    const aiReply = await askAI(prompt, textChannelId);
                    await speakInVoiceChannel(connection.joinConfig.guildId, aiReply, textChannelId);
                } catch (err: any) {
                    console.error('Voice conversation pipeline error:', err?.message || err);
                } finally {
                    activeUserCapture.delete(userId);
                    if (existsSync(oggFilePath)) {
                        try {
                            unlinkSync(oggFilePath);
                        } catch {}
                    }
                }
            })
            .catch((err) => {
                activeUserCapture.delete(userId);
                console.error('OGG stream pipeline error:', err?.message || err);
                if (existsSync(oggFilePath)) {
                    try {
                        unlinkSync(oggFilePath);
                    } catch {}
                }
            });
    });
}

async function joinUserVoiceChannel(
    guildId: string,
    voiceChannel: VoiceBasedChannel,
    voiceAdapterCreator: any,
    textChannelId: string
): Promise<VoiceConnection> {
    const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId,
        adapterCreator: voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false
    });

    if (existsSync(AUDIO_FILE)) {
        setTimeout(() => {
            playAudioFile(connection, AUDIO_FILE, false);
        }, 1500);
    }

    setTimeout(() => {
        attachVoiceListener(connection, textChannelId);
    }, 3000);

    return connection;
}

// --- 7. تسجيل أوامر Slash وتشغيل البوت ---
async function registerSlashCommands(token: string, clientId: string): Promise<void> {
    const commands = [
        new SlashCommandBuilder()
            .setName('join')
            .setDescription('الانضمام إلى القناة الصوتية الحالية')
            .toJSON()
    ];

    const rest = new REST({ version: '10' }).setToken(token);
    await rest.put(Routes.applicationCommands(clientId), { body: commands });
    console.log('Slash command /join registered.');
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ]
});

client.on('voiceStateUpdate', (oldState, newState) => {
    if (!newState.member || newState.member.user.bot) return;

    if (oldState.channelId !== newState.channelId && newState.channelId !== null) {
        const connection = getVoiceConnection(newState.guild.id);
        if (connection && connection.joinConfig.channelId === newState.channelId && existsSync(AUDIO_FILE)) {
            setTimeout(() => {
                playAudioFile(connection, AUDIO_FILE, false);
            }, 3500);
        }
    }
});

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const chatInteraction = interaction as ChatInputCommandInteraction;

    if (chatInteraction.commandName === 'join') {
        if (!chatInteraction.guild) {
            await chatInteraction.reply({ content: 'هذا الأمر يعمل داخل السيرفرات فقط.', ephemeral: true });
            return;
        }

        const member = await chatInteraction.guild.members.fetch(chatInteraction.user.id);
        const voiceChannel = member.voice.channel;

        if (!voiceChannel) {
            await chatInteraction.reply({ content: 'يجب أن تكون في قناة صوتية أولاً.', ephemeral: true });
            return;
        }

        await joinUserVoiceChannel(
            chatInteraction.guild.id,
            voiceChannel,
            chatInteraction.guild.voiceAdapterCreator,
            chatInteraction.channelId
        );
        await chatInteraction.reply('تم الدخول إلى القناة الصوتية.');
    }
});

client.on('messageCreate', async (message) => {
    if (message.author.bot || !client.user) return;
    if (!message.mentions.users.has(client.user.id) || message.mentions.everyone) return;

    const prompt = message.content
        .replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '')
        .trim();

    if (['join', '/join', 'انضم', 'ادخل'].includes(prompt.toLowerCase())) {
        const voiceChannel: VoiceBasedChannel | null | undefined = message.member?.voice.channel;
        if (!voiceChannel || !message.guild) {
            await message.reply('يجب أن تكون في قناة صوتية أولاً.');
            return;
        }

        await joinUserVoiceChannel(
            message.guild.id,
            voiceChannel,
            message.guild.voiceAdapterCreator,
            message.channel.id
        );
        await message.reply('تم الدخول إلى القناة الصوتية.');
        return;
    }

    if (!prompt) return;

    await message.channel.sendTyping();
    try {
        const answer = await askAI(prompt, message.channel.id);
        await message.reply(formatChatReplyWithEmojis(answer));
    } catch (err: any) {
        console.error('Groq error:', err);
        await message.reply(`خطأ في الاتصال بالخدمة: ${err?.message || err}`);
    }
});

client.once('clientReady', async () => {
    console.log(`Bot is online as ${client.user?.tag} using model ${MODEL_ID}`);
    const token = process.env.DISCORD_TOKEN;
    const clientId = process.env.CLIENT_ID;
    if (token && clientId) {
        try {
            await registerSlashCommands(token, clientId);
        } catch (err) {
            console.error('Failed to register slash commands:', err);
        }
    }
});

if (!process.env.DISCORD_TOKEN) {
    throw new Error('DISCORD_TOKEN غير مضبوط في متغيرات البيئة.');
}

client.login(process.env.DISCORD_TOKEN);

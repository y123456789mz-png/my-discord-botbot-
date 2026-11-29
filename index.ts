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
const MAX_HISTORY_MESSAGES = 9;
const AUDIO_FILE = join(process.cwd(), 'hey.mp3');

// --- إعدادات الصوت وكلمات النداء ---
const MIN_AUDIO_BYTES = 3800;
const SILENCE_DURATION_MS = 1700;
const WAKE_WORDS = ['جوسر', 'يا صديق'];

interface VoiceLanguageConfig {
    label: string;
    sttLang: string;
    ttsVoice: string;
    ttsLang: string;
    systemInstruction: string;
    ackReply: string;
}

const SUPPORTED_LANGUAGES: Record<string, VoiceLanguageConfig> = {
    ar: {
        label: 'العربية',
        sttLang: 'ar',
        ttsVoice: 'ar-SA-HamedNeural',
        ttsLang: 'ar-SA',
        systemInstruction: 'أجب دائماً باللغة العربية بوضوح واختصار ودون حشو.',
        ackReply: 'تم التحويل إلى اللغة العربية.'
    },
    en: {
        label: 'الإنجليزية',
        sttLang: 'en',
        ttsVoice: 'en-US-GuyNeural',
        ttsLang: 'en-US',
        systemInstruction: 'Always reply in clear, concise English suitable for voice chat.',
        ackReply: 'Switched to English.'
    },
    fr: {
        label: 'الفرنسية',
        sttLang: 'fr',
        ttsVoice: 'fr-FR-HenriNeural',
        ttsLang: 'fr-FR',
        systemInstruction: 'Réponds toujours en français clair et concis pour le chat vocal.',
        ackReply: 'Passage au français.'
    },
    es: {
        label: 'الإسبانية',
        sttLang: 'es',
        ttsVoice: 'es-ES-AlvaroNeural',
        ttsLang: 'es-ES',
        systemInstruction: 'Responde siempre en español claro y breve para chat de voz.',
        ackReply: 'Cambiado a español.'
    },
    de: {
        label: 'الألمانية',
        sttLang: 'de',
        ttsVoice: 'de-DE-ConradNeural',
        ttsLang: 'de-DE',
        systemInstruction: 'Antworte immer klar und kurz auf Deutsch für den Sprachchat.',
        ackReply: 'Auf Deutsch umgestellt.'
    },
    tr: {
        label: 'التركية',
        sttLang: 'tr',
        ttsVoice: 'tr-TR-AhmetNeural',
        ttsLang: 'tr-TR',
        systemInstruction: 'Sesli sohbet için her zaman açık ve kısa Türkçe yanıt ver.',
        ackReply: 'Türkçeye geçildi.'
    },
    ja: {
        label: 'اليابانية',
        sttLang: 'ja',
        ttsVoice: 'ja-JP-KeitaNeural',
        ttsLang: 'ja-JP',
        systemInstruction: 'ボイスチャット向けに常に簡潔で分かりやすい日本語で答えてください。',
        ackReply: '日本語に切り替えました。'
    },
    ko: {
        label: 'الكورية',
        sttLang: 'ko',
        ttsVoice: 'ko-KR-InJoonNeural',
        ttsLang: 'ko-KR',
        systemInstruction: '음성 채팅에 맞게 항상 간결하고 명확한 한국어로 답하세요.',
        ackReply: '한국어로 전환했습니다.'
    },
    ru: {
        label: 'الروسية',
        sttLang: 'ru',
        ttsVoice: 'ru-RU-DmitryNeural',
        ttsLang: 'ru-RU',
        systemInstruction: 'Всегда отвечай кратко и понятно на русском языке для голосового чата.',
        ackReply: 'Переключено на русский язык.'
    },
    it: {
        label: 'الإيطالية',
        sttLang: 'it',
        ttsVoice: 'it-IT-DiegoNeural',
        ttsLang: 'it-IT',
        systemInstruction: 'Rispondi sempre in italiano chiaro e breve per la chat vocale.',
        ackReply: 'Passato all’italiano.'
    },
    pt: {
        label: 'البرتغالية',
        sttLang: 'pt',
        ttsVoice: 'pt-BR-AntonioNeural',
        ttsLang: 'pt-BR',
        systemInstruction: 'Responda sempre em português claro e conciso para chat de voz.',
        ackReply: 'Alterado para português.'
    },
    hi: {
        label: 'الهندية',
        sttLang: 'hi',
        ttsVoice: 'hi-IN-MadhurNeural',
        ttsLang: 'hi-IN',
        systemInstruction: 'वॉइस चैट के लिए हमेशा स्पष्ट और संक्षिप्त हिंदी में उत्तर दें।',
        ackReply: 'हिंदी में बदल दिया गया है।'
    },
    ur: {
        label: 'الأردية',
        sttLang: 'ur',
        ttsVoice: 'ur-PK-AsadNeural',
        ttsLang: 'ur-PK',
        systemInstruction: 'وائس چیٹ کے لیے ہمیشہ واضح اور مختصر اردو میں جواب دیں۔',
        ackReply: 'اردو میں تبدیل کر دیا گیا ہے۔'
    }
};

const channelLanguageCodes = new Map<string, string>();

function getChannelLanguage(channelId: string): VoiceLanguageConfig {
    const code = channelLanguageCodes.get(channelId) || 'ar';
    return SUPPORTED_LANGUAGES[code] || SUPPORTED_LANGUAGES.ar;
}

function detectLanguageSwitchRequest(text: string): string | null {
    const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase();

    const switchTriggerRegex =
        /(?:تحويل|حول|غير|تغيير|بدل|تكلم|تحدث|احك|قل|رد|switch|change)\s*(?:الى|إلى|لـ|للـ|لغة|اللغة|باللغة|to|in)?/i;

    const languageMatchers: Array<{ code: string; patterns: RegExp[] }> = [
        { code: 'en', patterns: [/انجليز/i, /انقليز/i, /إنجليز/i, /english/i] },
        { code: 'ar', patterns: [/عرب/i, /arabic/i] },
        { code: 'fr', patterns: [/فرنس/i, /french/i] },
        { code: 'es', patterns: [/اسبان/i, /إسبان/i, /spanish/i] },
        { code: 'de', patterns: [/المان/i, /ألمان/i, /german/i] },
        { code: 'tr', patterns: [/ترك/i, /turkish/i] },
        { code: 'ja', patterns: [/يابان/i, /japanese/i] },
        { code: 'ko', patterns: [/كور/i, /korean/i] },
        { code: 'ru', patterns: [/روس/i, /russian/i] },
        { code: 'it', patterns: [/ايطال/i, /إيطال/i, /italian/i] },
        { code: 'pt', patterns: [/برتغال/i, /portuguese/i] },
        { code: 'hi', patterns: [/هند/i, /hindi/i] },
        { code: 'ur', patterns: [/ارد/i, /أرد/i, /urdu/i] }
    ];

    const hasSwitchIntent = switchTriggerRegex.test(normalized) || normalized.length <= 45;
    if (!hasSwitchIntent) return null;

    for (const entry of languageMatchers) {
        if (entry.patterns.some((re) => re.test(normalized))) {
            return entry.code;
        }
    }

    return null;
}

function buildSystemPrompt(channelId: string): string {
    const langCfg = getChannelLanguage(channelId);
    return (
        'أنت مساعد ذكاء اصطناعي ذكي، دقيق، ومباشر في روم صوتي ديسكورد. ' +
        'أجب بإجابات واضحة ومفيدة ومختصرة تناسب الاستماع الصوتي دون حشو أو مقدمات طويلة. ' +
        langCfg.systemInstruction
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

    const requestedLangCode = detectLanguageSwitchRequest(cleanPrompt);
    if (requestedLangCode && SUPPORTED_LANGUAGES[requestedLangCode]) {
        channelLanguageCodes.set(channelId, requestedLangCode);
        const switchedLang = SUPPORTED_LANGUAGES[requestedLangCode];
        saveToMemory(channelId, cleanPrompt, switchedLang.ackReply);
        return switchedLang.ackReply;
    }

    const history = getChannelMemory(channelId);
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: buildSystemPrompt(channelId) },
        ...history,
        { role: 'user', content: cleanPrompt }
    ];

    const stream = await groq.chat.completions.create({
        model: MODEL_ID,
        messages,
        temperature: 0.6,
        max_completion_tokens: 750,
        top_p: 1,
        reasoning_effort: 'medium',
        stream: true,
        stop: null
    });

    let fullReply = '';
    for await (const chunk of stream) {
        fullReply += chunk.choices?.[0]?.delta?.content || '';
    }

    const reply = fullReply.trim();
    if (!reply) {
        return 'لم يتم استلام نص من النموذج.';
    }

    saveToMemory(channelId, cleanPrompt, reply);
    return reply;
}

// --- 3. تحويل الصوت إلى نص وتنظيفه عبر Whisper على Groq ---
async function transcribeAudioFile(filePath: string, channelId: string): Promise<string> {
    const langCfg = getChannelLanguage(channelId);
    const transcription = await groq.audio.transcriptions.create({
        file: createReadStream(filePath),
        model: STT_MODEL_ID,
        language: langCfg.sttLang,
        temperature: 0.0,
        prompt: 'محادثة صوتية واضحة، مناداة مثل جوسر أو يا صديق، أسئلة مباشرة، وطلبات تغيير اللغة.'
    });
    return (transcription?.text || '').trim();
}

function isLikelyHallucination(text: string): boolean {
    const lower = text.toLowerCase();
    const suspiciousPhrases = [
        'نانسي',
        'قنقر',
        'تقانقور',
        'ترجمة',
        'اشترك في القناة',
        'لا تنس الاشتراك',
        'شكرا للمشاهدة',
        'subtitle',
        'subtitles'
    ];
    return suspiciousPhrases.some((phrase) => lower.includes(phrase));
}

function cleanTrailingNoiseWords(text: string): string {
    return text
        .replace(/\s+(?:يعد|هم|ام|اه|ايه)\s*[.،!؟]*$/u, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractPromptIfTriggered(spokenText: string): string | null {
    const cleanedNoise = cleanTrailingNoiseWords(spokenText);
    if (cleanedNoise.length < 2) return null;

    if (!/[\u0600-\u06FFa-zA-Z\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af\u0400-\u04ff\u0900-\u097f]/.test(cleanedNoise)) {
        return null;
    }

    if (isLikelyHallucination(cleanedNoise)) {
        console.log('Filtered likely Whisper hallucination:', cleanedNoise);
        return null;
    }

    if (!WAKE_WORDS.length) {
        return cleanedNoise;
    }

    const escapedWords = WAKE_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const wakePattern = new RegExp(`^(?:يا\\s+)?(?:${escapedWords.join('|')})[\\s،,.:!-]*`, 'i');

    if (!wakePattern.test(cleanedNoise)) {
        return null;
    }

    const afterWake = cleanTrailingNoiseWords(cleanedNoise.replace(wakePattern, '').trim());
    if (!afterWake) {
        return 'أهلاً، كيف أقدر أساعدك؟';
    }

    if (isLikelyHallucination(afterWake)) {
        console.log('Filtered likely Whisper hallucination after wake word:', afterWake);
        return null;
    }

    return afterWake;
}

// --- 4. تحويل النص إلى صوت عبر Edge TTS حسب لغة القناة وتشغيله ---
function detectArabic(text: string): boolean {
    return /[\u0600-\u06FF]/.test(text);
}

async function synthesizeSpeechFile(text: string, channelId: string): Promise<string | null> {
    const cleanText = text
        .replace(/[*_`#>-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 650);

    if (!cleanText) return null;

    const langCfg = getChannelLanguage(channelId);
    const useArabicFallback = langCfg.sttLang === 'ar' || detectArabic(cleanText);
    const voice = useArabicFallback && langCfg.sttLang === 'ar' ? 'ar-SA-HamedNeural' : langCfg.ttsVoice;
    const lang = useArabicFallback && langCfg.sttLang === 'ar' ? 'ar-SA' : langCfg.ttsLang;
    const outPath = join(tmpdir(), `tts-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`);

    try {
        const tts = new EdgeTTS({
            voice,
            lang,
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

                    const prompt = extractPromptIfTriggered(spokenText);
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
        await message.reply(answer);
        await speakInVoiceChannel(message.guildId || '', answer, message.channel.id);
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

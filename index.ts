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

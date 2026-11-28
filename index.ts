import { Client, GatewayIntentBits, VoiceBasedChannel } from 'discord.js';
import {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    StreamType,
    AudioPlayerStatus,
    getVoiceConnection,
    VoiceConnection
} from '@discordjs/voice';
import Groq from 'groq-sdk';
import http from 'http';
import { existsSync } from 'fs';
import { join } from 'path';
import 'dotenv/config';

try {
    require('libsodium-wrappers');
} catch {
    console.log('libsodium fallback loading.');
}

const MODEL_ID = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const MAX_HISTORY_MESSAGES = 9;
const AUDIO_FILE = join(process.cwd(), 'hey.mp3');

const SYSTEM_PROMPT =
    'أنت مساعد ذكاء اصطناعي مباشر ودقيق ومحايد. ' +
    'أجب بوضوح واختصار ودون أي شخصية أو ألقاب أو مجاملات. ' +
    'رد بنفس لغة سؤال المستخدم.';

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

    const history = getChannelMemory(channelId);
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...history,
        { role: 'user', content: cleanPrompt }
    ];

    const stream = await groq.chat.completions.create({
        model: MODEL_ID,
        messages,
        temperature: 1,
        max_completion_tokens: 2048,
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

// --- 3. تشغيل الصوت في القناة الصوتية ---
function playGreetingSound(connection: VoiceConnection): void {
    try {
        if (!existsSync(AUDIO_FILE)) {
            console.error(`ملف الصوت غير موجود: ${AUDIO_FILE}`);
            return;
        }

        const player = createAudioPlayer();
        const resource = createAudioResource(AUDIO_FILE, {
            inputType: StreamType.Arbitrary,
            inlineVolume: true
        });

        if (resource.volume) {
            resource.volume.setVolume(1.0);
        }

        connection.subscribe(player);
        connection.setSpeaking(true);
        player.play(resource);

        player.on(AudioPlayerStatus.Idle, () => {
            connection.setSpeaking(false);
        });

        player.on('error', (err) => {
            connection.setSpeaking(false);
            console.error('خطأ في مشغل الصوت:', err.message);
        });
    } catch (err) {
        console.error('فشل تشغيل الصوت:', err);
    }
}

// --- 4. إعداد بوت ديسكورد ---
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
        if (connection && connection.joinConfig.channelId === newState.channelId) {
            setTimeout(() => {
                playGreetingSound(connection);
            }, 3500);
        }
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

        const connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: message.guild.id,
            adapterCreator: message.guild.voiceAdapterCreator,
            selfDeaf: false,
            selfMute: false
        });

        await message.reply('تم الدخول إلى القناة الصوتية.');
        setTimeout(() => {
            playGreetingSound(connection);
        }, 3000);
        return;
    }

    if (!prompt) return;

    await message.channel.sendTyping();
    try {
        const answer = await askAI(prompt, message.channel.id);
        await message.reply(answer);
    } catch (err: any) {
        console.error('Groq error:', err);
        await message.reply(`خطأ في الاتصال بالخدمة: ${err?.message || err}`);
    }
});

client.once('clientReady', () => {
    console.log(`Bot is online as ${client.user?.tag} using model ${MODEL_ID}`);
});

if (!process.env.DISCORD_TOKEN) {
    throw new Error('DISCORD_TOKEN غير مضبوط في متغيرات البيئة.');
}

client.login(process.env.DISCORD_TOKEN);

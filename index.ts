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
import * as prism from 'prism-media';
import Groq from 'groq-sdk';
import http from 'http';
import { existsSync, unlinkSync, createWriteStream, createReadStream } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pipeline } from 'stream/promises';
import 'dotenv/config';

try {
    require('libsodium-wrappers');
} catch {
    console.log('libsodium fallback loading.');
}

const MODEL_ID = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const STT_MODEL_ID = 'whisper-large-v3-turbo';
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

// --- 3. تحويل الصوت إلى نص عبر Whisper على Groq ---
async function transcribeAudioFile(filePath: string): Promise<string> {
    const transcription = await groq.audio.transcriptions.create({
        file: createReadStream(filePath),
        model: STT_MODEL_ID,
        temperature: 0.0
    });
    return (transcription?.text || '').trim();
}

// --- 4. تحويل النص إلى صوت مجاني عبر Edge TTS وتشغيله ---
function detectArabic(text: string): boolean {
    return /[\u0600-\u06FF]/.test(text);
}

async function synthesizeSpeechFile(text: string): Promise<string | null> {
    const cleanText = text
        .replace(/[*_`#>-]/g, ' ')
        .replace(/[^\u0600-\u06FFa-zA-Z0-9\s.,!?؟،]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600);

    if (!cleanText) return null;

    const isArabic = detectArabic(cleanText);
    const voice = isArabic ? 'ar-SA-HamedNeural' : 'en-US-GuyNeural';
    const lang = isArabic ? 'ar-SA' : 'en-US';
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

async function speakInVoiceChannel(guildId: string, text: string): Promise<boolean> {
    const connection = getVoiceConnection(guildId);
    if (!connection) {
        console.warn('لا يوجد اتصال صوتي نشط للسيرفر:', guildId);
        return false;
    }

    const ttsFile = await synthesizeSpeechFile(text);
    if (!ttsFile) {
        console.warn('فشل توليد ملف TTS للنص:', text.slice(0, 80));
        return false;
    }

    playAudioFile(connection, ttsFile, true);
    return true;
}

// --- 5. الاستماع لصوت المستخدم في الروم الصوتية ---
function createOpusHeadBuffer(channels = 2, sampleRate = 48000, preSkip = 0): Buffer {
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

function attachVoiceListener(connection: VoiceConnection, textChannelId: string): void {
    const receiver = connection.receiver;

    receiver.speaking.on('start', (userId) => {
        console.log(`Speaking start detected for user: ${userId}`);

        const opusStream = receiver.subscribe(userId, {
            end: {
                behavior: EndBehaviorType.AfterSilence,
                duration: 1200
            }
        });

        const oggStream = new prism.opus.OggLogicalBitstream({
            opusHead: createOpusHeadBuffer(2, 48000, 0),
            pageSizeControl: {
                maxPackets: 10
            }
        });

        const oggFilePath = join(tmpdir(), `in-${userId}-${Date.now()}.ogg`);
        const writeStream = createWriteStream(oggFilePath);

        pipeline(opusStream, oggStream, writeStream)
            .then(async () => {
                try {
                    const spokenText = await transcribeAudioFile(oggFilePath);
                    console.log('Transcribed speech:', spokenText);
                    if (!spokenText) return;

                    const aiReply = await askAI(spokenText, textChannelId);
                    const channel = await client.channels.fetch(textChannelId).catch(() => null);
                    if (channel && channel.isTextBased() && 'send' in channel) {
                        await channel.send(`**صوت:** ${spokenText}\n${aiReply}`);
                    }

                    await speakInVoiceChannel(connection.joinConfig.guildId, aiReply);
                } catch (err: any) {
                    console.error('Voice conversation pipeline error:', err?.message || err);
                } finally {
                    if (existsSync(oggFilePath)) {
                        try {
                            unlinkSync(oggFilePath);
                        } catch {}
                    }
                }
            })
            .catch((err) => {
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

// --- 6. تسجيل أوامر Slash وتشغيل البوت ---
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
        await speakInVoiceChannel(message.guildId || '', answer);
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

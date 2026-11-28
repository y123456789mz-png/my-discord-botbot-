import { Client, GatewayIntentBits } from 'discord.js';
import { 
    joinVoiceChannel, 
    createAudioPlayer, 
    createAudioResource, 
    StreamType,
    AudioPlayerStatus,
    getVoiceConnection
} from '@discordjs/voice';
import http from 'http';
import { join } from 'path';
import ffmpeg from 'ffmpeg-static';

// استدعاء مكتبة التشفير لضمان التوافق مع قنوات ديسكورد
try {
    require('libsodium-wrappers');
} catch (e) {
    console.log("libsodium fallback loading.");
}

// --- 1. بوابة وهمية لـ Render ---
http.createServer((req, res) => {
    res.writeHead(200);
    res.end("AI Bot is Ready.");
}).listen(process.env.PORT || 3000);

// --- 2. الذاكرة المؤقتة (تتذكر آخر 9 رسائل لكل قناة) ---
interface ChatMessage {
    role: 'user' | 'assistant' | 'system';
    content: string;
}

const memoryStore: Record<string, ChatMessage[]> = {};
const MAX_HISTORY = 9;

function getHistory(channelId: string): ChatMessage[] {
    if (!memoryStore[channelId]) {
        memoryStore[channelId] = [];
    }
    return memoryStore[channelId];
}

function saveToHistory(channelId: string, role: 'user' | 'assistant', content: string) {
    const history = getHistory(channelId);
    history.push({ role, content });
    if (history.length > MAX_HISTORY) {
        history.shift();
    }
}

// --- 3. دالة الذكاء الاصطناعي المباشر (بدون شخصية) ---
async function askAI(prompt: string, channelId: string): Promise<string> {
    const GROQ_KEY = process.env.GROQ_API_KEY;
    if (!GROQ_KEY) {
        return "❌ GROQ_API_KEY غير موجود في متغيرات البيئة.";
    }

    const history = getHistory(channelId);

    const systemPrompt: ChatMessage = {
        role: "system",
        content: "أنت مساعد ذكاء اصطناعي مباشر ودقيق ومحايد. أجب بوضوح واختصار ودون أي شخصية أو ألقاب أو مجاملات أو عبارات مثل عزيزي. رد بنفس لغة سؤال المستخدم."
    };

    const messages: ChatMessage[] = [
        systemPrompt,
        ...history,
        { role: "user", content: prompt }
    ];

    try {
        const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${GROQ_KEY}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                model: "llama-3.3-70b-specdec",
                messages,
                temperature: 0.4,
                max_completion_tokens: 2048,
                top_p: 1,
                stream: false
            })
        });

        if (!response.ok) {
            const errBody = await response.text();
            console.error(`❌ Groq Error (${response.status}): ${errBody}`);
            return `❌ خطأ من Groq (${response.status}): \`${errBody.substring(0, 180)}\``;
        }

        const data: any = await response.json();
        const reply: string = data?.choices?.[0]?.message?.content?.trim() || "";

        if (!reply) {
            return "❌ لم يتم استلام نص من النموذج.";
        }

        saveToHistory(channelId, "user", prompt);
        saveToHistory(channelId, "assistant", reply);

        return reply;
    } catch (error: any) {
        console.error("❌ Connection Error:", error);
        return `❌ خطأ في الاتصال: \`${error?.message || error}\``;
    }
}

// --- 4. تشغيل الصوت في الروم الصوتية ---
function playGreetingSound(connection: any) {
    try {
        const player = createAudioPlayer();
        const audioPath = join(__dirname, '..', 'hey.mp3');
        console.log(`📡 [Sound] تشغيل الملف: ${audioPath}`);

        const resource = createAudioResource(audioPath, {
            inputType: StreamType.Arbitrary,
            inlineVolume: true
        });

        if (resource.volume) {
            resource.volume.setVolume(1.0);
        }

        connection.subscribe(player);
        connection.setSpeaking(true);
        player.play(resource);

        player.on(AudioPlayerStatus.Playing, () => {
            console.log("✅ [Sound] بدأ تشغيل الصوت.");
        });

        player.on(AudioPlayerStatus.Idle, () => {
            connection.setSpeaking(false);
        });

        player.on('error', (error) => {
            connection.setSpeaking(false);
            console.error("❌ [Sound] خطأ المشغل:", error.message);
        });
    } catch (error) {
        console.error("❌ [Sound] فشل إنشاء مصدر الصوت:", error);
    }
}

// --- 5. إعدادات بوت ديسكورد ---
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ]
});

client.on('voiceStateUpdate', (oldState, newState) => {
    if (newState.member?.user.bot) return;

    if (oldState.channelId !== newState.channelId && newState.channelId !== null) {
        const connection = getVoiceConnection(newState.guild.id);
        if (connection && connection.joinConfig.channelId === newState.channelId) {
            console.log(`👤 ${newState.member?.user.tag} دخل الروم.`);
            setTimeout(() => {
                playGreetingSound(connection);
            }, 3500);
        }
    }
});

client.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    const isMentioned = message.mentions.users.has(client.user!.id);
    if (!isMentioned || message.mentions.everyone) return;

    const prompt = message.content.replace(new RegExp(`<@!?${client.user!.id}>`, 'g'), '').trim();

    if (['join', '/join', 'انضم', 'ادخل'].includes(prompt.toLowerCase())) {
        if (message.member?.voice.channel) {
            const connection = joinVoiceChannel({
                channelId: message.member.voice.channel.id,
                guildId: message.guildId!,
                adapterCreator: message.guild!.voiceAdapterCreator,
                selfDeaf: false,
                selfMute: false
            });

            setTimeout(() => {
                playGreetingSound(connection);
            }, 3000);

            return message.reply("تم الدخول إلى القناة الصوتية.");
        } else {
            return message.reply("يجب أن تكون في قناة صوتية أولاً.");
        }
    }

    if (!prompt) return;

    await message.channel.sendTyping();
    const answer = await askAI(prompt, message.channel.id);
    await message.reply(answer);
});

client.once('clientReady', () => {
    console.log("✅ Bot is online.");
});

client.login(process.env.DISCORD_TOKEN);

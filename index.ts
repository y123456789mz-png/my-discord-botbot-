import asyncio
from collections import deque
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import discord
from discord.ext import commands
from groq import Groq

MODEL_ID = "llama-3.1-8b-instant"
MAX_HISTORY_MESSAGES = 9
AUDIO_FILE = "hey.mp3"

SYSTEM_PROMPT = (
    "أنت مساعد ذكاء اصطناعي مباشر ودقيق ومحايد. "
    "أجب بوضوح واختصار ودون أي شخصية أو ألقاب أو مجاملات. "
    "رد بنفس لغة سؤال المستخدم."
)


# --- بوابة HTTP بسيطة لإبقاء الخدمة نشطة على الاستضافة ---
class HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-type", "text/plain; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"AI Bot is online.")

    def log_message(self, format, *args):
        return


def start_health_server() -> None:
    port = int(os.environ.get("PORT", 3000))
    server = HTTPServer(("0.0.0.0", port), HealthHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


# --- إعداد Groq والذاكرة المؤقتة لكل قناة ---
def create_groq_client() -> Groq:
    api_key = os.environ.get("GROQ_API_KEY")
    if api_key:
        return Groq(api_key=api_key)
    return Groq()


groq_client = create_groq_client()
channel_memories: dict[int, deque] = {}


def get_channel_memory(channel_id: int) -> deque:
    if channel_id not in channel_memories:
        channel_memories[channel_id] = deque(maxlen=MAX_HISTORY_MESSAGES)
    return channel_memories[channel_id]


def ask_ai(prompt: str, channel_id: int) -> str:
    memory = get_channel_memory(channel_id)
    messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    messages.extend(list(memory))
    messages.append({"role": "user", "content": prompt})

    completion = groq_client.chat.completions.create(
        model=MODEL_ID,
        messages=messages,
    )

    reply = (completion.choices[0].message.content or "").strip()
    if not reply:
        return "لم يتم استلام نص من النموذج."

    memory.append({"role": "user", "content": prompt})
    memory.append({"role": "assistant", "content": reply})
    return reply


# --- إعداد بوت ديسكورد ---
intents = discord.Intents.default()
intents.message_content = True
intents.voice_states = True

bot = commands.Bot(command_prefix="!", intents=intents)


def play_greeting(voice_client: discord.VoiceClient) -> None:
    if not voice_client or not voice_client.is_connected():
        return
    if voice_client.is_playing():
        return
    if not os.path.exists(AUDIO_FILE):
        print(f"ملف الصوت غير موجود: {AUDIO_FILE}")
        return

    source = discord.FFmpegPCMAudio(AUDIO_FILE)
    voice_client.play(source)


@bot.event
async def on_ready():
    print(f"Bot is online as {bot.user}")


@bot.event
async def on_voice_state_update(
    member: discord.Member,
    before: discord.VoiceState,
    after: discord.VoiceState,
):
    if member.bot:
        return

    if before.channel != after.channel and after.channel is not None:
        voice_client = discord.utils.get(bot.voice_clients, guild=member.guild)
        if voice_client and voice_client.channel == after.channel:
            await asyncio.sleep(3.5)
            play_greeting(voice_client)


@bot.event
async def on_message(message: discord.Message):
    if message.author.bot or not bot.user:
        return

    if bot.user not in message.mentions or message.mention_everyone:
        return

    prompt = (
        message.content.replace(f"<@{bot.user.id}>", "")
        .replace(f"<@!{bot.user.id}>", "")
        .strip()
    )

    if prompt.lower() in {"join", "/join", "انضم", "ادخل"}:
        if not message.author.voice or not message.author.voice.channel:
            await message.reply("يجب أن تكون في قناة صوتية أولاً.")
            return

        target_channel = message.author.voice.channel
        voice_client = discord.utils.get(bot.voice_clients, guild=message.guild)

        if voice_client:
            await voice_client.move_to(target_channel)
        else:
            voice_client = await target_channel.connect()

        await message.reply("تم الدخول إلى القناة الصوتية.")
        await asyncio.sleep(3.0)
        play_greeting(voice_client)
        return

    if not prompt:
        return

    async with message.channel.typing():
        try:
            answer = await asyncio.to_thread(ask_ai, prompt, message.channel.id)
        except Exception as exc:
            answer = f"خطأ أثناء الاتصال بالخدمة: {exc}"

    await message.reply(answer)


if __name__ == "__main__":
    start_health_server()
    token = os.environ.get("DISCORD_TOKEN")
    if not token:
        raise RuntimeError("DISCORD_TOKEN غير مضبوط في متغيرات البيئة.")
    bot.run(token)

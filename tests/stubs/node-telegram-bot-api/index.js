// Test-only stand-in: prints every outgoing message so the smoke test can see what main.js really sent.
module.exports = class FakeBot {
  on() {}
  async sendMessage(chat, text, opts) { console.log('FAKE_TG_SEND ' + JSON.stringify({ chat, text: String(text).slice(0, 80), buttons: opts && opts.reply_markup ? opts.reply_markup.inline_keyboard.flat().length : 0 })); }
  async setMyCommands() { console.log('FAKE_TG_COMMANDS'); }
  async deleteMessage() {}
  async editMessageText() {}
  async answerCallbackQuery() {}
  async stopPolling() {}
};

// Envio do aviso semanal. O texto é SEMPRE genérico (sem resumo, número ou exercício): S-12.
// Erros do fetch não são logados (a URL contém o token do bot).
//  Hoje: Telegram. Outros canais (WhatsApp) entram
// aqui com a mesma assinatura: async (usuario, texto) => boolean.
export function criarNotificador(config, fetchImpl = fetch) {
  async function telegram(usuario, texto) {
    const chat = config.telegramChats.get(usuario);
    if (!config.telegramToken || !chat) return false;
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: String(texto).slice(0, 300), disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
      return r.ok;
    } catch {
      return false; // aviso é conveniência; nunca derruba a análise
    }
  }
  return async function notificar(usuario, texto) {
    return telegram(usuario, texto);
  };
}

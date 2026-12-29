import { SYSTEM_PROMPT } from "@/lib/prompt";
import { modeloCriar, modeloResponder, temLacunas } from "@/lib/modelo";

export const maxDuration = 60;

const MODELOS = [
  process.env.GEMINI_MODEL || "gemini-3.8-flash",
  ...(process.env.GEMINI_FALLBACK_MODELS || "gemini-3.6-flash,gemini-3.5-flash-lite")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
];
const MAX = 8000;
const TRANSIENTES = [429, 500, 502, 503, 504];
const PRAZO = 48000;
const POR_TENTATIVA = 18000;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function chamar(modelo, prompt, limite) {
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      }),
      signal: AbortSignal.timeout(limite),
    }
  );
  const data = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, data };
}

// Devolve { texto } ou { texto: null, erros }
async function consultar(prompt) {
  if (!process.env.GEMINI_API_KEY) return { texto: null, erros: ["GEMINI_API_KEY não encontrada"] };

  const inicio = Date.now();
  const descartados = new Set();
  const erros = [];
  const registrar = (msg) => {
    console.error("Gemini", msg);
    erros.push(msg);
  };

  for (let rodada = 0; rodada < 2; rodada++) {
    for (const modelo of MODELOS) {
      if (descartados.has(modelo)) continue;
      const restante = PRAZO - (Date.now() - inicio);
      if (restante < 3000) return { texto: null, erros };

      try {
        const { status, ok, data } = await chamar(modelo, prompt, Math.min(POR_TENTATIVA, restante));
        if (ok) {
          const texto = (data.candidates?.[0]?.content?.parts || [])
            .filter((p) => !p.thought)
            .map((p) => p.text || "")
            .join("")
            .trim();
          if (texto) return { texto };
          registrar(`${modelo}: resposta vazia`);
          descartados.add(modelo);
          continue;
        }
        registrar(`${modelo} (${status}): ${data?.error?.message}`);
        if (!TRANSIENTES.includes(status)) descartados.add(modelo);
      } catch (e) {
        registrar(`${modelo}: ${e?.message || e}`);
      }
      await espera(1000);
    }
  }
  return { texto: null, erros };
}

async function tratar(req) {
  const code = process.env.ACCESS_CODE;
  if (code && req.headers.get("x-access-code") !== code) {
    return Response.json({ error: "Código de acesso inválido." }, { status: 401 });
  }

  const b = await req.json().catch(() => ({}));
  const clip = (s) => String(s || "").trim().slice(0, MAX);
  const responder = b.acao === "responder";
  let prompt;

  if (responder) {
    if (!clip(b.original) || !clip(b.diretrizes))
      return Response.json({ error: "Informe o e-mail original e as diretrizes." }, { status: 400 });
    prompt = `Ação: Responder E-mail\nDiretrizes da resposta: ${clip(b.diretrizes)}\nE-mail Original: "${clip(b.original)}"`;
  } else {
    if (!clip(b.topicos))
      return Response.json({ error: "Informe o assunto ou os tópicos." }, { status: 400 });
    prompt = `Ação: Criar E-mail\nDestinatário: ${clip(b.destinatario) || "Não informado"}\nAssunto / Tópicos a abordar: ${clip(b.topicos)}`;
  }

  const { texto, erros } = await consultar(prompt);
  if (texto) return Response.json({ texto });

  const alt = responder
    ? modeloResponder({ original: clip(b.original), diretrizes: clip(b.diretrizes) })
    : modeloCriar({ destinatario: clip(b.destinatario), topicos: clip(b.topicos) });

  return Response.json({
    texto: alt.texto,
    aviso:
      `A IA está indisponível no momento [DIAGNÓSTICO: ${erros.join(" | ")}]. Este e-mail foi montado automaticamente a partir de um ${alt.origem}, sem IA.` +
      (temLacunas(alt.texto) ? " Preencha os campos entre colchetes e revise antes de enviar." : " Revise antes de enviar."),
  });
}

export async function POST(req) {
  try {
    return await tratar(req);
  } catch (e) {
    return Response.json({ error: "Erro interno: " + (e?.message || e) }, { status: 500 });
  }
}

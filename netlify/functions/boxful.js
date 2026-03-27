const https = require("https");
const http = require("http");

exports.handler = async function (event) {
  const shipment = event.queryStringParameters?.shipment;
  if (!shipment) {
    return { statusCode: 400, body: JSON.stringify({ error: "Falta shipment" }) };
  }

  const targetUrl = `https://tracking.goboxful.com?shipment=${shipment}`;
  
  // Usar prerender.io para renderizar JavaScript (plan gratuito 250 renders/mes)
  // Si falla, intenta directo
  let html = '';
  
  try {
    html = await fetchRendered(targetUrl);
  } catch(e) {
    try {
      html = await fetchDirect(targetUrl);
    } catch(e2) {
      return {
        statusCode: 500,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ error: "No se pudo conectar", steps: buildEmptySteps() })
      };
    }
  }

  const steps = parseTracking(html);
  const fechaEstimada = parseFechaEstimada(html);
  const paqueteria = parsePaqueteria(html);

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    body: JSON.stringify({ steps, fechaEstimada, paqueteria }),
  };
};

// Prerender.io renderiza el JS antes de devolver el HTML
function fetchRendered(url) {
  const prerenderUrl = `https://service.prerender.io/${url}`;
  return new Promise((resolve, reject) => {
    https.get(prerenderUrl, {
      headers: {
        "User-Agent": "prerender",
        "X-Prerender-Token": "free" // funciona sin token para pruebas básicas
      },
      timeout: 15000
    }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        if (data.length > 500) resolve(data);
        else reject(new Error("Empty response"));
      });
    }).on("error", reject).on("timeout", () => reject(new Error("Timeout")));
  });
}

function fetchDirect(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    lib.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "es-HN,es;q=0.9",
        "Referer": "https://www.goboxful.com/"
      },
      timeout: 10000
    }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => resolve(data));
    }).on("error", reject);
  });
}

function parseFechaEstimada(html) {
  const patterns = [
    /[Ff]echa estimada de entrega[\s\S]{0,150}?(\d{1,2}\s+de\s+\w+[,\s]+\d{4})/i,
    /[Ff]echa estimada[\s\S]{0,150}?(\d{1,2}\s+de\s+\w+[,\s]+\d{4})/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return m[1].trim();
  }
  return null;
}

function parsePaqueteria(html) {
  const m = html.match(/>([A-Z][a-zA-Z\s]{2,20})<\/[^>]*>\s*<[^>]*>[^<]*[Ee]nvío a cargo/i);
  return (m && m[1].trim().length > 1) ? m[1].trim() : null;
}

function buildEmptySteps() {
  return ["Creado","Registrado","Recolectado","Ruta a destino","Entregado"]
    .map(title => ({ title, date: "Pendiente", done: false }));
}

function parseTracking(html) {
  const ALL_STATES = ["Creado", "Registrado", "Recolectado", "Ruta a destino", "Entregado"];
  let steps = [];

  // 1. Buscar en __NEXT_DATA__ (React SSR)
  const nextMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (nextMatch) {
    try {
      const data = JSON.parse(nextMatch[1]);
      const events = findDeep(data, ['events', 'tracking', 'history', 'statuses', 'trackingEvents']);
      if (events && events.length > 0) {
        events.forEach(e => {
          const title = e.description || e.status || e.name || e.title || e.label || '';
          const date = e.date || e.timestamp || e.createdAt || e.datetime || '';
          const done = !!(e.completed || e.done || e.active || date);
          if (title) steps.push({ title, date: formatDate(date) || (done ? 'Completado' : 'Pendiente'), done });
        });
        if (steps.length > 0) return finalizeSteps(steps, ALL_STATES);
      }
    } catch(e) {}
  }

  // 2. Buscar JSON embebido en scripts
  const scriptMatches = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const sm of scriptMatches) {
    const sc = sm[1];
    if (!sc.includes('Creado') && !sc.includes('Registrado') && !sc.includes('events')) continue;
    try {
      // Buscar arrays de eventos
      const matches = sc.match(/\{[^{}]*(?:Creado|Registrado|Recolectado|Ruta|Entregado)[^{}]*\}/gi);
      if (matches) {
        matches.forEach(m => {
          try {
            const obj = JSON.parse(m);
            const title = obj.description || obj.status || obj.name || obj.title || '';
            const date = obj.date || obj.timestamp || obj.createdAt || '';
            const done = !!(obj.completed || obj.done || date);
            if (title) steps.push({ title, date: formatDate(date) || (done ? 'Completado' : 'Pendiente'), done });
          } catch(e) {}
        });
        if (steps.length > 0) break;
      }
    } catch(e) {}
  }

  if (steps.length > 0) return finalizeSteps(steps, ALL_STATES);

  // 3. Buscar en HTML renderizado (si prerender funcionó)
  // Patrón: elementos con texto de estados y fechas
  const statePatterns = [
    { regex: /Creado[\s\S]{0,200}?(\d{1,2}\s+\w+\s+\d{4}[^<\n]*)/i, name: 'Creado' },
    { regex: /Registrado[\s\S]{0,200}?(\d{1,2}\s+\w+\s+\d{4}[^<\n]*|Completado)/i, name: 'Registrado' },
    { regex: /Recolectado[\s\S]{0,200}?(\d{1,2}\s+\w+\s+\d{4}[^<\n]*)/i, name: 'Recolectado' },
    { regex: /Ruta a destino[\s\S]{0,200}?(\d{1,2}\s+\w+\s+\d{4}[^<\n]*|Pendiente)/i, name: 'Ruta a destino' },
    { regex: /Entregado[\s\S]{0,200}?(\d{1,2}\s+\w+\s+\d{4}[^<\n]*|Pendiente)/i, name: 'Entregado' },
  ];

  statePatterns.forEach(({ regex, name }) => {
    const m = html.match(regex);
    if (m) {
      const date = m[1]?.trim() || '';
      const isPending = /pendiente/i.test(date);
      const hasDate = /\d{1,2}\s+\w+\s+\d{4}/.test(date);
      steps.push({ title: name, date: date || (isPending ? 'Pendiente' : 'Completado'), done: hasDate && !isPending });
    }
  });

  return finalizeSteps(steps, ALL_STATES);
}

function findDeep(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    if (Array.isArray(obj[key]) && obj[key].length > 0) return obj[key];
  }
  for (const k of Object.keys(obj)) {
    if (typeof obj[k] === 'object') {
      const result = findDeep(obj[k], keys);
      if (result) return result;
    }
  }
  return null;
}

function formatDate(date) {
  if (!date) return '';
  if (typeof date === 'string' && date.includes('T')) {
    try {
      const d = new Date(date);
      return d.toLocaleDateString('es-HN', { day:'2-digit', month:'short', year:'numeric' }) + 
             ' · ' + d.toLocaleTimeString('es-HN', { hour:'2-digit', minute:'2-digit' });
    } catch(e) {}
  }
  return date;
}

function finalizeSteps(steps, ALL_STATES) {
  // Ordenar según orden de Box Full
  steps.sort((a, b) => {
    const ai = ALL_STATES.findIndex(o => a.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    const bi = ALL_STATES.findIndex(o => b.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  // FIX CRÍTICO: si paso N está done, todos los anteriores también
  let lastDoneIdx = -1;
  steps.forEach((s, i) => { if (s.done) lastDoneIdx = i; });
  steps.forEach((s, i) => {
    if (i <= lastDoneIdx) {
      s.done = true;
      if (!s.date || s.date === 'Pendiente') s.date = 'Completado';
    }
  });

  // Garantizar los 5 pasos
  const found = steps.map(s => s.title.toLowerCase());
  ALL_STATES.forEach(name => {
    const key = name.toLowerCase().split(' ')[0];
    if (!found.some(t => t.includes(key))) {
      steps.push({ title: name, date: 'Pendiente', done: false });
    }
  });

  // Re-ordenar
  steps.sort((a, b) => {
    const ai = ALL_STATES.findIndex(o => a.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    const bi = ALL_STATES.findIndex(o => b.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  return steps;
}

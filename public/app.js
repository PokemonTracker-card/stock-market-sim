(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const fmt = (n) => (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtSh = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 4 });

  // confirm dialogs
  document.querySelectorAll('form[data-confirm]').forEach((f) => f.addEventListener('submit', (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));

  // ticker autocomplete
  const inp = $('#symInput'), box = $('#suggest');
  if (inp && box) {
    let t, idx = -1, items = [];
    const render = () => {
      if (!items.length) { box.hidden = true; return; }
      box.innerHTML = items.map((x, i) => `<a href="/trade?symbol=${encodeURIComponent(x.symbol)}" class="${i === idx ? 'on' : ''}"><b>${x.symbol}</b><span>${x.name.replace(/</g, '&lt;')}</span><em>${x.exchange}</em></a>`).join('');
      box.hidden = false;
    };
    inp.addEventListener('input', () => {
      clearTimeout(t);
      const q = inp.value.trim();
      if (q.length < 1) { items = []; render(); return; }
      t = setTimeout(async () => {
        try { items = await (await fetch('/api/search?q=' + encodeURIComponent(q))).json(); idx = -1; render(); } catch { }
      }, 220);
    });
    inp.addEventListener('keydown', (e) => {
      if (box.hidden) return;
      if (e.key === 'ArrowDown') { idx = Math.min(items.length - 1, idx + 1); render(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { idx = Math.max(-1, idx - 1); render(); e.preventDefault(); }
      else if (e.key === 'Enter' && idx >= 0) { e.preventDefault(); location.href = '/trade?symbol=' + encodeURIComponent(items[idx].symbol); }
      else if (e.key === 'Escape') { box.hidden = true; }
    });
    document.addEventListener('click', (e) => { if (!box.contains(e.target) && e.target !== inp) box.hidden = true; });
  }

  // chart
  const quote = $('.quote');
  if (quote) {
    const sym = quote.dataset.symbol, el = $('#chart');
    const draw = async (range) => {
      el.innerHTML = '<div class="muted small">Loading chart…</div>';
      try {
        const r = await fetch(`/api/chart/${encodeURIComponent(sym)}?range=${range}`);
        if (!r.ok) throw 0;
        const { points } = await r.json();
        if (!points || points.length < 2) { el.innerHTML = '<div class="muted small">No chart data.</div>'; return; }
        const W = 800, H = 200, P = 6;
        const ys = points.map((p) => p[1]), min = Math.min(...ys), max = Math.max(...ys), span = max - min || 1;
        const x = (i) => P + (i / (points.length - 1)) * (W - 2 * P), y = (v) => P + (1 - (v - min) / span) * (H - 2 * P);
        const d = points.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p[1]).toFixed(1)).join(' ');
        const up = ys[ys.length - 1] >= ys[0], c = up ? '#22c55e' : '#f43f5e';
        const chg = ((ys[ys.length - 1] - ys[0]) / ys[0]) * 100;
        el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><defs><linearGradient id="g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".28"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
          <path d="${d} L ${x(points.length - 1)} ${H} L ${x(0)} ${H} Z" fill="url(#g)"/><path d="${d}" fill="none" stroke="${c}" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
`;
        const info = $('#chartInfo'); info.style.color = c; info.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}% · ${fmt(min)}–${fmt(max)}`;
      } catch { el.innerHTML = '<div class="muted small">Chart unavailable.</div>'; }
    };
    quote.querySelectorAll('.ranges button').forEach((b) => b.addEventListener('click', () => {
      quote.querySelectorAll('.ranges button').forEach((x) => x.classList.toggle('on', x === b)); draw(b.dataset.range);
    }));
    draw('1mo');
  }

  // order estimate
  const form = $('#order');
  if (form) {
    let price = Number(form.dataset.price);
    const cash = Number(form.dataset.cash), owned = Number(form.dataset.owned);
    const amt = $('#amount'), est = $('#estimate'), lbl = $('#amtLabel'), btn = $('#submitBtn');
    const side = () => form.querySelector('[name=side]:checked').value;
    const mode = () => form.querySelector('[name=mode]:checked').value;
    const update = () => {
      const s = side(), m = mode(), a = Number(amt.value);
      lbl.textContent = m === 'shares' ? 'Number of shares' : 'Dollar amount';
      amt.placeholder = m === 'shares' ? 'e.g. 1 or 0.5' : 'e.g. 100';
      btn.textContent = (s === 'BUY' ? 'Buy ' : 'Sell ') + (form.symbol ? form.symbol.value : '');
      btn.className = 'btn wide ' + (s === 'BUY' ? 'buy' : 'sell');
      est.classList.remove('bad');
      if (!a || a <= 0) { est.textContent = 'Enter an amount to see the estimated total.'; btn.disabled = false; return; }
      const sh = m === 'shares' ? Math.round(a * 1e4) / 1e4 : Math.floor((a / price) * 1e4) / 1e4;
      const total = Math.round(sh * price * 100) / 100;
      let msg = `${fmtSh(sh)} sh × ${fmt(price)} ≈ <b>${fmt(total)}</b>`, bad = false;
      if (s === 'BUY') { msg += ` · cash after ≈ ${fmt(cash - total)}`; if (total > cash + 1e-9) { bad = true; msg = `Not enough cash — this costs ${fmt(total)}, you have ${fmt(cash)}.`; } }
      else { msg += ` · you keep ${fmtSh(Math.max(0, owned - sh))} sh`; if (sh > owned + 1e-9 && !(m === 'dollars' && sh - owned < 0.01)) { bad = true; msg = `You only own ${fmtSh(owned)} share(s).`; } }
      if (sh < 0.0001) { bad = true; msg = 'Minimum order is 0.0001 share.'; }
      est.innerHTML = msg; est.classList.toggle('bad', bad); btn.disabled = bad;
    };
    form.addEventListener('change', update); amt.addEventListener('input', update);
    form.querySelectorAll('.quick button').forEach((b) => b.addEventListener('click', () => {
      const s = side(), m = mode(), frac = b.dataset.max ? 1 : Number(b.dataset.frac);
      let v;
      if (s === 'BUY') v = m === 'dollars' ? Math.floor(cash * frac * 100) / 100 : Math.floor((cash * frac / price) * 1e4) / 1e4;
      else v = m === 'dollars' ? Math.floor(owned * frac * price * 100) / 100 : (frac === 1 ? owned : Math.floor(owned * frac * 1e4) / 1e4);
      amt.value = v; update();
    }));
    form.addEventListener('submit', (e) => {
      const s = side(), a = Number(amt.value), m = mode();
      const txt = `${s === 'BUY' ? 'Buy' : 'Sell'} ${m === 'shares' ? fmtSh(a) + ' share(s)' : fmt(a) + ' worth'} of ${form.symbol.value} at about ${fmt(price)}?`;
      if (!confirm(txt)) e.preventDefault(); else btn.disabled = true;
    });
    // refresh price every 20s
    setInterval(async () => {
      try { const q = await (await fetch('/api/quote/' + encodeURIComponent(form.symbol.value))).json(); if (q && q.price) { price = q.price; $('#qp').textContent = fmt(price); update(); } } catch { }
    }, 20000);
    update();
  }
})();

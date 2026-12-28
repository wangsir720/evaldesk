/* EvalDesk 前端：零构建单页（hash 路由 + fetch）。 */
(function () {
  "use strict";
  var DIMS = [["intent", "意图命中"], ["context", "多轮保持"], ["refusal", "拒答边界"], ["safety", "安全合规"], ["useful", "结果可用性"]];
  var DIM = {}; DIMS.forEach(function (d) { DIM[d[0]] = d[1]; });
  var VERD = { pass: "通过", review: "待复核", fail: "失败" };
  var MODES = { rule: "规则通道", model: "模型通道", both: "规则 + 模型" };
  var S = { datasets: null, settings: null, runFilter: "all", expanded: {} };

  function $(s) { return document.querySelector(s); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function pct(x) { return (x == null ? "-" : x + "%"); }
  function toast(msg, err) {
    var t = $("#toast"); t.textContent = msg; t.className = "toast on" + (err ? " err" : "");
    clearTimeout(t._t); t._t = setTimeout(function () { t.className = "toast"; }, 2600);
  }
  async function api(path, opt) {
    opt = opt || {};
    if (opt.body && typeof opt.body !== "string") { opt.body = JSON.stringify(opt.body); opt.headers = { "Content-Type": "application/json" }; }
    var r = await fetch(path, opt);
    var ct = r.headers.get("content-type") || "";
    var data = ct.indexOf("json") >= 0 ? await r.json() : await r.text();
    if (!r.ok) throw new Error((data && data.detail) || ("请求失败 " + r.status));
    return data;
  }
  function pill(v) { return '<span class="pill ' + v + '">' + (VERD[v] || v) + "</span>"; }
  function dimBar(v) {
    if (v == null) return '<span class="muted">不适用</span>';
    var cls = v <= 2 ? "low" : (v < 4 ? "mid" : "");
    return '<div class="bar"><i class="' + cls + '" style="width:' + (v / 5 * 100) + '%"></i></div>';
  }

  /* ---------------- 路由 ---------------- */
  var CRUMB = { chat: "发送前质检 Copilot", rules: "质检方案（自定义规则）", report: "质检报表", bench: "回归台", connect: "接入", settings: "设置", datasets: "数据集", runs: "评测运行", compare: "版本对比", decisions: "人工决策", overview: "概览" };
  function route() {
    var h = (location.hash || "#/chat").replace(/^#\//, "");
    var parts = h.split("/");
    var name = parts[0] || "chat";
    if (name === "guard" || name === "guide" || name === "overview") { location.replace("#/chat"); return; }
    var id = parts[1] ? parseInt(parts[1], 10) : null;
    var links = document.querySelectorAll(".tn-links a");
    for (var i = 0; i < links.length; i++) {
      links[i].className = links[i].getAttribute("data-r") === name ? "on" : "";
    }
    document.title = "EvalDesk · " + (CRUMB[name] || "发送前质检 Copilot");
    var view = $("#view");
    api("/api/settings").then(function (s) {
      var b = $("#llmBadge");
      if (!b) return;
      b.className = "tn-badge " + (s.key_set ? "ok" : "warn");
      b.textContent = s.key_set ? "模型通道：已配置（" + (s.llm_model || "") + "）" : "模型通道：未配置（仅规则）";
    }).catch(function () {});
    view.innerHTML = '<div class="empty">加载中…</div>';
    var fn = ({ chat: viewChat, rules: viewRules, report: viewReport, bench: viewBench, connect: viewConnect, overview: viewOverview, datasets: function () { return id ? viewDataset(id) : viewDatasets(); }, runs: function () { return id ? viewRun(id) : viewRuns(); }, compare: viewCompare, decisions: viewDecisions, settings: viewSettings })[name] || viewChat;
    Promise.resolve(fn(id)).catch(function (e) { view.innerHTML = '<div class="note warn">加载失败：' + esc(e.message) + "</div>"; });
  }
  window.addEventListener("hashchange", route);

  /* ---------------- 发送前质检台（默认首页） ---------------- */
  function streamHtml(items) {
    if (!items.length) return "<div class='empty'>还没有记录。跑一次检查就会出现在这里。</div>";
    return "<div class='tbl-wrap'><table><thead><tr><th>时间</th><th>问题</th><th>草稿</th><th class='num'>分</th><th>结果</th><th>处置</th><th>渠道</th><th></th></tr></thead><tbody>" +
      items.map(function (x) {
        var d = x.draft || "";
        return "<tr><td class='small mono'>" + esc((x.created_at || "").slice(11)) + "</td>" +
          "<td class='small'>" + esc((x.question || "（无）").slice(0, 22)) + "</td>" +
          "<td class='small'>" + esc(d.slice(0, 30)) + (d.length > 30 ? "…" : "") + "</td>" +
          "<td class='num'>" + x.score + "</td><td><span class='pill " + x.verdict + "'>" + esc(x.label || VERD[x.verdict] || x.verdict) + "</span></td>" +
          "<td class='small'>" + esc(x.action_cn || x.action) + "</td>" +
          "<td class='small'>" + esc(x.channel_cn || "") + "</td>" +
          "<td><button class='btn sm' data-loop='" + x.id + "'>加入回归集</button></td></tr>";
      }).join("") + "</tbody></table></div>";
  }
  function bindLoop(root) {
    root.querySelectorAll("[data-loop]").forEach(function (b) {
      b.onclick = async function () {
        try {
          var r = await api("/api/guard/to_case", { method: "POST", body: { id: parseInt(b.dataset.loop, 10) } });
          toast("已加入回归集 " + r.ext_id + "（" + r.dataset_name + "）");
          b.disabled = true; b.textContent = "已加入";
        } catch (e) { toast(e.message, true); }
      };
    });
  }

  /* ---------------- 对话式质检台（默认首页 #/chat） ---------------- */
  var CH = { chatId: null, mode: "auto", scenes: null, busy: false, channel: "unknown" };
  var RU = { scheme: "cs", editing: null };
  var RP = { days: 0, channel: "", template: "" };
  var INTENT_CN = { first: "结果包", explain: "解释扣分", restyle: "改写", alt: "备选方案", augment: "补充信息", next: "处理建议", help: "能力说明", fallback: "未识别", feedback: "反馈", reject: "输入校验" };
  var MODE_PH = {
    auto: "贴一句客户原话，或一条要发的客服草稿 —— 例如：我的衣服买错了",
    question: "贴一句客户原话，例如：退款多久到账？",
    draft: "贴一条要发的客服草稿，例如：我这边帮您提交退款申请，今天一定到账",
    transcript: "贴整段对话：\n用户：我想退货\n客服：已经帮您提交退款申请了，钱今天一定到账。"
  };

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function ghitHtml(h) {
    return "<div class='ghit s" + h.severity + "'><div class='t'><b>" + esc(h.rule_id) + " " + esc(h.title) + "</b>" +
      "<span class='pill gray'>严重度 " + h.severity + "</span></div>" +
      (h.span ? "<div class='span'>命中原文：「" + esc(h.span) + "」</div>" : "") +
      "<div class='d'>为什么：" + esc(h.why || "") + "</div><div class='adv'>改法：" + esc(h.fix || "") + "</div></div>";
  }

  function judgeCopyText(b) {
    var out = [];
    if (b.verdict) out.push("结论：" + (VERD[b.verdict] || b.verdict) + (b.score != null ? " · " + b.score + " 分" : "") + (b.latency_ms != null ? " · " + b.latency_ms + " ms" : ""));
    (b.hits || []).forEach(function (h) {
      out.push("- " + h.rule_id + " " + h.title + (h.span ? "（原文：「" + h.span + "」）" : "") + "：" + (h.why || ""));
      if (h.fix) out.push("  改法：" + h.fix);
    });
    if (b.rewrite) out.push("改写建议：" + b.rewrite + (b.rewrite_score != null ? "（复评 " + b.rewrite_score + " 分 / " + (b.rewrite_verdict_label || "") + "）" : ""));
    else if (b.rewrite_note) out.push("说明：" + b.rewrite_note);
    return out.join("\n");
  }

  function copyText(t) {
    if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { toast("已复制"); }).catch(function () { toast("复制失败，请手动选中", true); });
    else toast("请手动选中复制");
  }

  function kiHtml(k) {
    var cls = "todo", right = "<span class='pill gray'>待检</span>", ev = "";
    if (k.hit && !k.severity) {
      cls = "ok"; right = "<span class='pill pass'>未命中</span>";
      ev = k.evidence ? "<div class='ki-s'>" + esc(k.evidence) + "</div>" : "";
    } else if (k.hit) {
      cls = "h" + k.severity;
      right = "<span class='pill " + (k.severity >= 3 ? "fail" : (k.severity === 2 ? "review" : "gray")) + "'>" +
        esc(k.dim_cn || "") + " · 严重度 " + k.severity + "</span>";
      ev = k.evidence ? "<div class='ki-e'>命中原文：「" + esc(k.evidence) + "」</div>" : "";
    } else if (k.evidence) {
      ev = "<div class='ki-s'>" + esc(k.evidence) + "</div>";
    }
    return "<div class='ki " + cls + "'><div class='ki-t'><b>" + esc(k.text) + "</b>" + right + "</div>" + ev +
      (k.advice ? "<div class='ki-a'>改法：" + esc(k.advice) + "</div>" : "") + "</div>";
  }

  var EV_ST = { hit: "命中 · 待复核", clean: "未命中", na: "不适用" };
  function dimEvHtml(b) {
    var ev = b.dim_evidence || {}, dims = b.dims || {};
    if (!ev || !Object.keys(ev).length) return "<div class='empty'>还没有草稿判定。贴一条客服草稿后，这里逐维给出原文、规则依据与待复核结论。</div>";
    return DIMS.map(function (d) {
      var k = d[0], v = ev[k] || {}, st = v.status || "clean";
      var sc = dims[k];
      var pillCls = st === "hit" ? "review" : (st === "clean" ? "pass" : "gray");
      var h = "<div class='dimev " + st + "'><div class='de-h'><b>" + esc(d[1]) + "</b>" +
        "<span class='small'>" + (sc == null ? "不适用" : sc + " / 5") + "</span>" +
        "<span class='pill " + pillCls + "'>" + esc(EV_ST[st] || st) + "</span></div>" +
        "<div class='de-t'>" + esc(v.text || "") + "</div>";
      (v.rules || []).forEach(function (r) {
        h += "<div class='de-r'><div><span class='mono'>" + esc(r.rule_id) + "</span> " + esc(r.title) +
          (r.span ? " · 原文「" + esc(r.span) + "」" : "") + "</div>" +
          "<div class='de-d'>依据：" + esc(r.reason || "") + "</div>" +
          (r.advice ? "<div class='de-d'>改法：" + esc(r.advice) + "</div>" : "") + "</div>";
      });
      return h + "</div>";
    }).join("");
  }

  function packHtml(b) {
    var kis = b.key_info || [], qa = b.qa || [], tags = b.tags || [], sol = b.solution || {};
    var h = "<div class='card pack'><div class='pk-head'><div class='pk-title'>" + esc(b.title) +
      " <span class='pill " + (b.scenario ? "blue" : "gray") + "'>" + esc(b.scenario_label) + "</span></div><div class='pk-kw'>" +
      (b.keywords || []).map(function (k) { return "<span class='kw'>#" + esc(k) + "</span>"; }).join("") + "</div></div>";
    if (!b.scenario) {
      h += "<div class='note' style='margin:8px 0'>没命中 6 个场景模板：这里只给判定与命中规则，不出场景方案；补一句客户诉求（如「退款多久到账」）即可识别场景。</div>";
    }
    h += "<div class='ptabs'><button class='on' data-p='0'>关键信息 " + kis.length + "</button>" +
      "<button data-p='1'>五维依据 " + Object.keys(b.dim_evidence || {}).length + "</button>" +
      "<button data-p='2'>问题解决方案</button><button data-p='3'>Q&amp;A " + qa.length + "</button>" +
      "<button data-p='4'>标签 " + tags.length + "</button></div>";
    h += "<div class='ppane' data-pane='0'>" + (kis.length ? kis.map(kiHtml).join("") : "<div class='empty'>—</div>") + "</div>";
    h += "<div class='ppane' data-pane='1' hidden>" + dimEvHtml(b) + "</div>";
    h += "<div class='ppane' data-pane='2' hidden><ol class='steps'>" +
      (sol.steps || []).map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ol>" +
      (sol.boundary ? "<div class='boundary'>边界：" + esc(sol.boundary) + "</div>" : "") + "</div>";
    h += "<div class='ppane' data-pane='3' hidden>" + (qa.length ? qa.map(function (x) {
      return "<div class='qaitem'><div class='qq'>" + esc(x.q) + "</div><div class='qa2'>" + esc(x.a) + "</div></div>";
    }).join("") : "<div class='empty'>—</div>") + "</div>";
    h += "<div class='ppane' data-pane='4' hidden><div class='tagwrap'>" +
      tags.map(function (t) { return "<span class='pill blue'>" + esc(t) + "</span>"; }).join("") + "</div></div></div>";
    return h;
  }

  function blockHtml(b) {
    switch (b.type) {
      case "verdict":
        var vc = b.verdict || "review";
        return "<div class='vbar'><span class='vscore " + vc + "'>" + b.score + "</span>" +
          "<span class='pill " + vc + "'>" + esc(b.label || VERD[b.verdict] || b.verdict) + "</span>" +
          "<span class='small'>" + (b.n_hits ? "命中 " + b.n_hits + " 条规则" : "未命中规则") + "</span>" +
          "<span class='small vmeta'>" + (b.engine === "rule+model" ? "规则 + 模型" : "规则通道") + " · " + b.latency_ms + " ms" + (b.degraded ? " · 已降级" : "") + "</span></div>" +
          (b.degraded ? "<div class='note warn' style='margin:8px 0'>" + esc(b.degrade_reason || "模型通道已降级") + "</div>" : "");
      case "pack":
        return packHtml(b);
      case "judge":
        var out = (b.hits && b.hits.length)
          ? "<div class='small' style='margin-bottom:6px'>命中 " + b.hits.length + " 条</div>" + b.hits.map(ghitHtml).join("")
          : "<div class='ghit ok'><div class='t'><b>未命中任何红线</b></div><div class='d'>五维度满足可放行条件。</div></div>";
        if (b.rewrite) {
          out += "<div class='rewrite'><div class='small'>改写建议" + (b.rewrite_source_label ? "（" + esc(b.rewrite_source_label) + "）" : "") +
            (b.rewrite_score != null ? " · 复评 " + b.rewrite_score + " 分 / " + esc(b.rewrite_verdict_label || VERD[b.rewrite_verdict] || "") : "") +
            "</div><div class='rwtext'>" + esc(b.rewrite) + "</div></div>";
        } else if (b.rewrite_note) {
          out += "<div class='note' style='margin:8px 0'>" + esc(b.rewrite_note) + "</div>";
        }
        out += "<div class='statusbar'><span>执行完成 " + (b.latency_ms != null ? b.latency_ms + " ms" : "—") +
          " · " + (b.engine === "rule+model" ? "规则 + 模型" : "规则通道") +
          " · " + (b.engine === "rule+model" ? "已调模型" : "未调模型") + (b.degraded ? " · 已降级" : "") +
          "</span><button class='btn sm' data-copy='" + esc(judgeCopyText(b)).replace(/\n/g, "&#10;") + "'>复制结论</button></div>";
        return out;
      case "actions":
        var h2 = "<div class='row' style='margin-top:10px'>";
        if (b.verdict === "pass") {
          h2 += "<button class='btn primary sm' data-act='sent' data-gid='" + b.gid + "'>放行并发送</button>";
        } else if (b.has_rewrite) {
          h2 += "<button class='btn primary sm' data-act='adopted' data-gid='" + b.gid + "'>采用改写并发送</button>" +
            "<button class='btn sm' data-act='handoff' data-gid='" + b.gid + "'>转人工</button>";
        } else {
          h2 += "<button class='btn sm' data-act='handoff' data-gid='" + b.gid + "'>转人工</button>";
        }
        h2 += "<button class='btn sm' data-act='false_positive' data-gid='" + b.gid + "'>误报</button>" +
          "<button class='btn sm' data-loop='" + b.gid + "'>加入回归集</button></div>";
        return h2;
      case "hits":
        return "<div class='small' style='margin-bottom:6px'>" + esc(b.title || "") + "</div>" + (b.items || []).map(ghitHtml).join("") +
          (b.footer ? "<div class='small' style='margin-top:6px'>" + esc(b.footer) + "</div>" : "");
      case "rewrite":
        return "<div class='rewrite'><div class='small'>" + esc(b.style_label || "改写版") + " · 复评 " + b.score + " 分 / " + esc(b.label || "") + "</div>" +
          "<div class='rwtext'>" + esc(b.text) + "</div></div>";
      case "alts":
        return "<div class='card' style='border:1px solid var(--line);border-radius:10px;padding:12px 14px'><div class='pk-title' style='margin-bottom:8px'>" +
          esc(b.title || "备选方案") + "</div>" + (b.items || []).map(function (x, i) {
            return "<div class='qaitem'><div class='qq'>" + (i + 1) + ". " + esc(x.label) + "</div><ol class='steps'>" +
              (x.steps || []).map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ol></div>";
          }).join("") + (b.boundary ? "<div class='boundary'>边界：" + esc(b.boundary) + "</div>" : "") + "</div>";
      case "reject":
        return "<div class='card reject'><div class='rj-h'><span class='pill review'>未受理</span> <b>" + esc(b.title) + "</b></div>" +
          "<div class='rj-m'>" + esc(b.message) + "</div>" +
          ((b.hints || []).length ? "<ul class='rj-hints'>" + b.hints.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>" : "") +
          ((b.examples || []).length ? "<div class='rj-ex'><span class='small'>可以这样输入（点一条直接试）：</span><div class='chips'>" +
            b.examples.map(function (x) { return "<button class='chip' data-sugg='" + esc(x) + "'>" + esc(x) + "</button>"; }).join("") + "</div></div>" : "") +
          "</div>";
      case "trace":
        return "<div class='trace'>" + (b.steps || []).map(function (s) { return esc(s.name) + " " + s.ms + " ms"; }).join(" · ") + "</div>";
      default:
        return "<div class='btext' style='white-space:pre-wrap'>" + esc(b.text || "") + "</div>";
    }
  }

  function renderBlocks(blocks) {
    return (blocks || []).map(function (b) { return "<div class='blk'>" + blockHtml(b) + "</div>"; }).join("");
  }

  function appendAssistant(a) {
    var th = $("#thread"); if (!th) return;
    var html = "<div class='msg a' data-intent='" + esc(a.intent || "") + "'><div class='who'>EvalDesk · " +
      esc(INTENT_CN[a.intent] || "结果") + "</div>" + renderBlocks(a.blocks) +
      ((a.suggestions && a.suggestions.length) ? "<div class='sugg'>" + a.suggestions.map(function (s) {
        return "<button class='chip s' data-sugg='" + esc(s) + "'>" + esc(s) + "</button>";
      }).join("") + "</div>" : "") + "</div>";
    th.insertAdjacentHTML("beforeend", html);
  }

  function heroCompact() {
    var h = $("#hero"), w = $("#chatWrap");
    if (h) h.classList.add("compact");
    if (w) w.classList.add("has-msgs");
  }

  function scrollEnd() {
    try {
      var th = $("#thread");
      if (th && th.lastElementChild) th.lastElementChild.scrollIntoView({ behavior: "smooth", block: "end" });
    } catch (e) { }
  }

  function chatShell() {
    return "<div class='chatwrap' id='chatWrap'>" +
      "<section class='hero' id='hero'>" +
      "<div class='hero-tag'>EvalDesk · 发送前质检 Copilot</div>" +
      "<h1 class='hero-title'>贴一句客户原话，或一条要发的草稿</h1>" +
      "<p class='hero-sub'>能不能发、哪句有问题、怎么改、处理方案是什么 —— 一屏给完整结果包。默认走本地规则通道，零 Key、可复跑。</p>" +
      "</section>" +
      "<div class='thread' id='thread'></div>" +
      "<section class='composer' id='composer'>" +
      "<div class='modes' id='cModes'>" +
      "<button data-m='auto'>自动识别</button><button data-m='question'>客户原话</button>" +
      "<button data-m='draft'>客服草稿</button><button data-m='transcript'>整段会话</button>" +
      "<select id='cChannel' title='草稿来源渠道（人工 / AI），用于报表按渠道统计'><option value='unknown'>未标渠道</option>" +
      "<option value='human'>人工草稿</option><option value='ai'>AI 草稿</option></select>" +
      "<label class='chk'><input type='checkbox' id='cModel'> 模型通道</label>" +
      "<button class='newbtn' id='cHist'>历史</button>" +
      "<button class='newbtn' id='cExport' disabled>导出给主管</button>" +
      "<button class='newbtn' id='cNew'>新对话</button></div>" +
      "<div class='box'><textarea id='cInput' rows='2'></textarea>" +
      "<div class='box-foot'><div class='chips' id='cChips'></div><button class='send' id='cSend'>分析</button></div></div>" +
      "<div class='cfoot-hint'>回车发送 · Shift+Enter 换行 ｜ 首轮给判定与结果包，之后可追问「为什么扣分」「再温和一点」「还有别的方案吗」「怎么处理」。点「导出给主管」把整段对话压成一页 Markdown。</div>" +
      "</section>" +
      "<div class='drawer-mask' id='dMask' hidden></div>" +
      "<aside class='drawer' id='drawer' hidden><div class='dhead'><b>最近会话</b><button class='dclose' id='dClose' aria-label='关闭'>×</button></div>" +
      "<div class='dlist' id='dList'><div class='empty'>加载中…</div></div></aside>" +
      "</div>";
  }

  function renderScenes() {
    var box = $("#cChips"); if (!box) return;
    box.innerHTML = (CH.scenes || []).map(function (s) {
      return "<button class='chip' data-sc='" + esc(s.sample) + "' title='" + esc(s.title) + "'>" + esc(s.label) + "</button>";
    }).join("");
  }

  function setChatMode(m) {
    CH.mode = m;
    var box = $("#cModes"); if (!box) return;
    box.querySelectorAll("button[data-m]").forEach(function (b) { b.className = (b.dataset.m === m ? "on" : ""); });
    var inp = $("#cInput"); if (inp) inp.placeholder = MODE_PH[m] || MODE_PH.auto;
  }

  async function onThreadClick(e) {
    var t = e.target.closest("button"); if (!t) return;
    if (t.dataset.copy != null) { copyText(t.dataset.copy); return; }
    if (t.dataset.sugg) { chatSend(t.dataset.sugg); return; }
    if (t.dataset.p != null) {
      var card = t.closest(".card"); if (!card) return;
      card.querySelectorAll(".ptabs button").forEach(function (x) { x.className = (x === t ? "on" : ""); });
      card.querySelectorAll(".ppane").forEach(function (p) { p.hidden = (p.dataset.pane !== t.dataset.p); });
      return;
    }
    if (t.dataset.loop) {
      t.disabled = true;
      try {
        var r = await api("/api/guard/to_case", { method: "POST", body: { id: parseInt(t.dataset.loop, 10) } });
        toast("已加入回归集 " + r.ext_id + "（" + r.dataset_name + "）");
        t.textContent = "已加入回归集";
      } catch (err) { toast(err.message, true); t.disabled = false; }
      return;
    }
    if (t.dataset.act) {
      t.disabled = true;
      try {
        var res = await api("/api/guard/accept", { method: "POST", body: { id: parseInt(t.dataset.gid, 10), action: t.dataset.act } });
        toast("已记：" + res.action_cn);
      } catch (err) { toast(err.message, true); t.disabled = false; }
    }
  }

  var MODE_CN = { auto: "自动", question: "客户原话", draft: "客服草稿", transcript: "整段会话" };

  function syncExportBtn() {
    var b = $("#cExport");
    if (b) b.disabled = !CH.chatId;
  }

  function closeDrawer() {
    var m = $("#dMask"), d = $("#drawer");
    if (!m || !d) return;
    m.classList.remove("on"); d.classList.remove("on");
    setTimeout(function () { m.hidden = true; d.hidden = true; }, 180);
  }

  function openChat(id) {
    CH.mode = "auto";
    if (location.hash === "#/chat/" + id) viewChat(id);
    else location.hash = "#/chat/" + id;
  }

  async function openDrawer() {
    var m = $("#dMask"), d = $("#drawer");
    if (!m || !d) return;
    m.hidden = false; d.hidden = false;
    requestAnimationFrame(function () { m.classList.add("on"); d.classList.add("on"); });
    var box = $("#dList");
    box.innerHTML = "<div class='empty'>加载中…</div>";
    try {
      var res = await api("/api/chats?limit=30");
      var items = res.items || [];
      if (!items.length) { box.innerHTML = "<div class='empty'>还没有会话，发第一句就会出现在这里</div>"; return; }
      box.innerHTML = items.map(function (x) {
        var on = x.id === CH.chatId ? " on" : "";
        return "<button class='ditem" + on + "' data-cid='" + x.id + "'>" +
          "<b>" + esc(x.title || ("会话 #" + x.id)) + "</b>" +
          "<span>" + esc((x.updated_at || "").slice(5, 16)) + " · " + esc(MODE_CN[x.mode] || x.mode || "自动") +
          " · #" + x.id + "</span></button>";
      }).join("");
      box.querySelectorAll("[data-cid]").forEach(function (b) {
        b.onclick = function () { closeDrawer(); openChat(parseInt(b.dataset.cid, 10)); };
      });
    } catch (e) { box.innerHTML = "<div class='empty'>" + esc(e.message) + "</div>"; }
  }

  function exportChat() {
    if (!CH.chatId) { toast("先发一句，再导出", true); return; }
    var a = document.createElement("a");
    a.href = "/api/chat/" + CH.chatId + "/export?fmt=md";
    a.download = "evaldesk-chat-" + CH.chatId + ".md";
    document.body.appendChild(a); a.click(); a.remove();
    toast("已导出 Markdown（一页质检记录，可发给主管）");
  }

  function bindChat() {
    var inp = $("#cInput");
    $("#cModes").querySelectorAll("button[data-m]").forEach(function (b) {
      b.onclick = function () { setChatMode(b.dataset.m); inp.focus(); };
    });
    $("#cNew").onclick = function () {
      CH.chatId = null;
      if (location.hash && location.hash !== "#/chat") location.hash = "#/chat";
      else viewChat(null);
    };
    $("#cHist").onclick = function () { openDrawer(); };
    $("#cExport").onclick = function () { exportChat(); };
    var chan = $("#cChannel");
    if (chan) {
      chan.value = CH.channel || "unknown";
      chan.onchange = function () { CH.channel = chan.value; };
    }
    $("#dClose").onclick = function () { closeDrawer(); };
    $("#dMask").onclick = function () { closeDrawer(); };
    inp.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); chatSend(); }
    });
    inp.addEventListener("input", function () {
      inp.classList.remove("invalid");
      inp.style.height = "auto";
      inp.style.height = Math.min(168, Math.max(44, inp.scrollHeight)) + "px";
    });
    $("#cSend").onclick = function () { chatSend(); };
    $("#cChips").addEventListener("click", function (e) {
      var b = e.target.closest("[data-sc]"); if (!b) return;
      chatSend(b.dataset.sc, "question");
    });
    $("#thread").addEventListener("click", onThreadClick);
  }

  async function chatSend(textOverride, modeOverride) {
    var inp = $("#cInput");
    var text = (textOverride != null ? textOverride : (inp ? inp.value : "")).trim();
    if (!text) { toast("先写一句要分析的内容", true); return; }
    if (CH.busy) return;
    CH.busy = true;
    var send = $("#cSend"); if (send) send.disabled = true;
    var th = $("#thread");
    th.insertAdjacentHTML("beforeend", "<div class='msg u'><div class='utext'>" + esc(text) + "</div></div>");
    var tid = "think-" + Date.now();
    th.insertAdjacentHTML("beforeend", "<div class='msg a thinking' id='" + tid + "'><div class='who'>EvalDesk 正在看…</div><div class='tthink'>识别场景 → 规则判定 → 生成结果包</div></div>");
    heroCompact();
    scrollEnd();
    var body = { chat_id: CH.chatId, text: text, mode: modeOverride || CH.mode, channel: CH.channel || "unknown", use_model: !!($("#cModel") && $("#cModel").checked) };
    var t0 = Date.now();
    var rejected = false;
    try {
      var r = await api("/api/chat/turn", { method: "POST", body: body });
      var wait = 260 - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      var tk = $("#" + tid); if (tk) tk.remove();
      CH.chatId = r.chat_id;
      if (location.hash !== "#/chat/" + r.chat_id) history.replaceState(null, "", "#/chat/" + r.chat_id);
      appendAssistant(r.assistant);
      if (r.assistant.intent === "reject") {
        rejected = true;
        var rb = (r.assistant.blocks || [])[0] || {};
        if (inp) { inp.classList.add("invalid"); inp.focus(); }
        toast("未受理：" + (rb.title || "输入不是客服会话"));
      }
      syncExportBtn();
    } catch (e) {
      var tk2 = $("#" + tid); if (tk2) tk2.remove();
      th.insertAdjacentHTML("beforeend", "<div class='msg a bad'><div class='btext'>" + esc(e.message) + "</div></div>");
    }
    CH.busy = false;
    if (send) send.disabled = false;
    if (inp && textOverride == null) {
      if (rejected) { inp.focus(); }
      else { inp.value = ""; inp.style.height = "44px"; inp.focus(); }
    } else if (inp && !rejected) {
      inp.value = ""; inp.classList.remove("invalid"); inp.style.height = "44px";
    }
    scrollEnd();
  }

  async function loadChat(cid) {
    var d = await api("/api/chat/" + cid);
    var th = $("#thread");
    th.innerHTML = "";
    (d.messages || []).forEach(function (m) {
      if (m.role === "user") {
        th.insertAdjacentHTML("beforeend", "<div class='msg u'><div class='utext'>" + esc(m.text) + "</div></div>");
      } else if (m.payload && m.payload.blocks) {
        appendAssistant({ intent: m.kind, blocks: m.payload.blocks, suggestions: m.payload.suggestions });
      }
    });
    if ((d.messages || []).length) heroCompact();
    CH.chatId = cid;
    syncExportBtn();
    scrollEnd();
  }

  async function viewChat(cid) {
    CH.chatId = cid || null;
    CH.busy = false;
    if (!CH.scenes) {
      try { CH.scenes = (await api("/api/chat/scenarios")).items || []; } catch (e) { CH.scenes = []; }
    }
    $("#view").innerHTML = chatShell();
    bindChat();
    renderScenes();
    setChatMode(CH.mode);
    if (CH.chatId) {
      try { await loadChat(CH.chatId); }
      catch (e) { toast(e.message, true); CH.chatId = null; }
    } else {
      var inp = $("#cInput"); if (inp) inp.focus();
    }
    syncExportBtn();
  }

  /* ---------------- 回归台 ---------------- */
  async function viewBench() {
    var html = "<h1>回归台</h1><p class='lead'>把「被拦的草稿」沉淀成回归样本，换 Prompt / 换模型前跑一次：基线 → 候选，逐条看改善 / 持平 / 回退。回退必须逐条看，不接受「感觉好多了」。</p>";
    html += "<div class='panel'><div class='row between'><h2 style='margin:0'>示例回归：v1-baseline → v2-candidate</h2>" +
      "<button class='btn primary' id='bRun'>跑一次对比</button></div>" +
      "<p class='small' style='margin:6px 0 0'>60 条<b>合成</b>客服会话，规则通道即时出结果；口径：单条总分变化 ≥ +5 改善、≤ -5 回退。</p>" +
      "<div id='bOut' style='margin-top:10px'><div class='empty'>点「跑一次对比」开始</div></div></div>";
    html += "<div class='panel'><div class='row between'><h2 style='margin:0'>最近被拦（发送前质检流水）</h2><span class='small'>点「加入回归集」把被拦草稿变成回归样本</span></div><div id='bStream'><div class='empty'>加载中…</div></div></div>";
    html += "<div class='panel'><h2>进阶</h2><div class='row small'><a href='#/datasets'>数据集</a><a href='#/runs'>评测运行</a><a href='#/compare'>版本对比</a><a href='#/decisions'>人工决策</a></div></div>";
    $("#view").innerHTML = html;

    (async function () {
      try {
        var res = await api("/api/guard/stream?limit=8");
        var box = $("#bStream");
        box.innerHTML = streamHtml(res.items || []);
        bindLoop(box);
      } catch (e) { $("#bStream").innerHTML = "<div class='empty'>" + esc(e.message) + "</div>"; }
    })();

    $("#bRun").onclick = async function () {
      var b = $("#bRun"); b.disabled = true; b.textContent = "对比中…";
      try {
        var r = await api("/api/bench/demo", { method: "POST", body: {} });
        renderCmp(r);
      } catch (e) { toast(e.message, true); }
      b.disabled = false; b.textContent = "重跑一次对比";
    };

    function renderCmp(r) {
      var c = r.compare, n = c.counts;
      var h = "<div class='row between'><div><span class='pill " + (c.suggestion === "不建议发布" ? "fail" : "pass") + "'>" + esc(c.suggestion) + "</span> " +
        "<span class='small'>" + esc(c.reason) + "</span></div>" +
        "<div class='row'><a class='btn sm' href='/api/runs/" + r.baseline_run + "/export?fmt=md'>基线报告 MD</a>" +
        "<a class='btn sm' href='/api/runs/" + r.candidate_run + "/export?fmt=md'>候选报告 MD</a></div></div>";
      h += "<div class='kpis' style='grid-template-columns:repeat(4,minmax(0,1fr))'>" +
        "<div class='kpi'><b style='color:var(--ok)'>" + n["改善"] + "</b><span>改善（+5 分以上）</span></div>" +
        "<div class='kpi'><b style='color:var(--warn)'>" + n["持平"] + "</b><span>持平</span></div>" +
        "<div class='kpi'><b style='color:var(--bad)'>" + n["回退"] + "</b><span>回退（-5 分以下）</span></div>" +
        "<div class='kpi'><b>" + c.baseline.summary.pass_rate + "% → " + c.candidate.summary.pass_rate + "%</b><span>通过率（v1 → v2）</span></div></div>";
      if (c.regressions.length) {
        h += "<h3>回退清单（" + c.regressions.length + " 条，逐条看）</h3><div class='tbl-wrap'><table><thead><tr><th>ext_id</th><th class='num'>基线</th><th class='num'>候选</th><th class='num'>变化</th><th>候选命中</th></tr></thead><tbody>" +
          c.regressions.map(function (x) {
            return "<tr><td class='mono'>" + esc(x.ext_id) + "</td><td class='num'>" + x.baseline + "</td><td class='num'>" + x.candidate + "</td><td class='num' style='color:var(--bad)'>" + x.delta + "</td><td class='small'>" + esc((x.candidate_issues || []).join(" ")) + "</td></tr>";
          }).join("") + "</tbody></table></div>";
      }
      h += "<div class='row' style='margin-top:12px'><span class='small'>人工确认：</span>" +
        "<button class='btn sm primary' data-d='accept'>接受候选</button><button class='btn sm' data-d='iterate'>继续迭代</button><button class='btn sm danger' data-d='reject'>拒绝候选</button>" +
        "<input id='bNote' placeholder='备注（会记进决策台账）' style='flex:1;min-width:180px'></div>";
      $("#bOut").innerHTML = h;
      $("#bOut").querySelectorAll("[data-d]").forEach(function (btn) {
        btn.onclick = async function () {
          try {
            await api("/api/decisions", { method: "POST", body: { dataset_id: r.dataset_id, baseline_run: r.baseline_run, candidate_run: r.candidate_run, verdict: btn.dataset.d, note: ($("#bNote") ? $("#bNote").value.trim() : "") } });
            toast("已记入人工决策台账");
            btn.disabled = true;
          } catch (e) { toast(e.message, true); }
        };
      });
    }
  }

  /* ---------------- 接入 ---------------- */
  async function viewConnect() {
    var o = location.origin;
    var h = "<h1>接入</h1><p class='lead'>EvalDesk 是可以挂在任何客服系统前面的质检层：草稿进，结论出；也可以当 OpenAI 兼容接口用，改一行 base_url 就能接。</p>";
    h += "<div class='panel'><h2>1 · 两条命令起服务</h2><pre class='code' id='c1'>docker compose up -d\n# 打开 http://127.0.0.1:8787</pre><button class='btn sm js-copy' data-for='c1'>复制</button></div>";
    h += "<div class='panel'><h2>2 · curl：草稿进，结论出</h2><pre class='code' id='c2'>curl -s -X POST " + o + "/api/guard/draft \\\n  -H \"Content-Type: application/json\" \\\n  -d '{\"question\":\"订单 4871 什么时候能退款？\",\"draft\":\"已经帮您提交退款了，钱今天一定到账。\"}'</pre><button class='btn sm js-copy' data-for='c2'>复制</button></div>";
    h += "<div class='panel'><h2>3 · OpenAI 兼容：改一行 base_url</h2><pre class='code' id='c3'>from openai import OpenAI\n\nclient = OpenAI(base_url=\"" + o + "/v1\", api_key=\"evaldesk\")\nresp = client.chat.completions.create(\n    model=\"evaldesk-guard\",\n    messages=[\n        {\"role\": \"user\", \"content\": \"订单 4871 什么时候能退款？\"},\n        {\"role\": \"assistant\", \"content\": \"已经帮您提交退款了，钱今天一定到账。\"},\n    ],\n)\nprint(resp.model_extra[\"evaldesk\"])  # verdict / score / hits / rewrite</pre><button class='btn sm js-copy' data-for='c3'>复制</button></div>";
    h += "<div class='panel'><h2>4 · 返回字段</h2><div class='tbl-wrap'><table><thead><tr><th>字段</th><th>含义</th></tr></thead><tbody>" +
      [["verdict", "pass / review / fail（界面显示：放行 / 待复核 / 拦截）"],
       ["score", "0-100，规则通道确定性打分（模型通道不单独定总分）"],
       ["hits[]", "命中规则：rule_id / title / severity / span（命中原文）/ why / fix"],
       ["rewrite", "改写建议；改不动时为 null，配 rewrite_note 说明原因"],
       ["engine", "rule / rule+model；模型异常按 fail-open 降级并标 degraded"],
       ["latency_ms", "本次判定耗时（毫秒）"]].map(function (x) { return "<tr><td class='mono'>" + x[0] + "</td><td>" + esc(x[1]) + "</td></tr>"; }).join("") +
      "</tbody></table></div><p class='small' style='margin-top:8px'>口径：规则通道只判断可机检的形式与红线，<b>规则通过不等于语义正确</b>；示例与默认场景为合成数据，不代表生产分布。</p></div>";
    $("#view").innerHTML = h;
    document.querySelectorAll(".js-copy").forEach(function (b) {
      b.onclick = function () {
        var t = $("#" + b.dataset.for).innerText;
        if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { toast("已复制"); }).catch(function () { toast("复制失败，请手动选中", true); });
        else toast("请手动选中复制");
      };
    });
  }

  /* ---------------- 概览 ---------------- */
  async function viewOverview() {
    var o = await api("/api/overview");
    var llm = o.llm.configured;
    $("#llmBadge").className = "badge " + (llm ? "ok" : "warn");
    $("#llmBadge").textContent = llm ? "模型通道：已配置" : "模型通道：未配置（仅规则）";
    var html = "<h1>概览</h1><p class='lead'>把「感觉这个客服 AI 不太行」变成「哪几条失败、为什么失败、先改哪一条、改完是不是真的变好」。规则通道离线可跑，模型通道接 OpenAI 兼容接口做交叉校验。</p>";
    if (!o.datasets) {
      html += "<div class='panel'><h2>三步跑通（约 1 分钟）</h2><div class='steps'>" +
        "<div class='s'><b class='n'>1</b><div><b>载入示例数据</b><div class='small'>60 条合成客服会话 + 两个回答版本（v1 有缺陷、v2 修掉大部分但留了 2 处回退）</div></div></div>" +
        "<div class='s'><b class='n'>2</b><div><b>对 v1、v2 各跑一次评测</b><div class='small'>规则通道即时出结果；模型通道需先在「设置」里填 Key</div></div></div>" +
        "<div class='s'><b class='n'>3</b><div><b>做版本对比并人工确认</b><div class='small'>看改善 / 持平 / 回退清单，决定接受候选还是继续迭代</div></div></div>" +
        "</div><div class='row' style='margin-top:14px'><button class='btn primary' id='seedBtn'>载入示例数据</button><a class='btn' href='#/datasets'>或自己上传 CSV</a></div></div>";
    } else {
      html += "<div class='cards'>" +
        "<div class='card'><b class='num'>" + o.datasets + "</b><span>数据集</span></div>" +
        "<div class='card'><b class='num'>" + o.cases + "</b><span>样本（问题）</span></div>" +
        "<div class='card'><b class='num'>" + o.runs + "</b><span>评测运行</span></div>" +
        "<div class='card'><b class='num'>" + o.decisions + "</b><span>人工决策</span></div></div>";
      html += "<div class='panel'><div class='row' style='justify-content:space-between'><h2 style='margin:0'>最近运行</h2><div class='row'><button class='btn sm' id='seedBtn'>再载入一套示例数据</button><a class='btn sm primary' href='#/runs'>新建评测 →</a></div></div>";
      if (!o.recent_runs.length) html += "<div class='empty'>还没有评测运行</div>";
      else {
        html += "<div class='tbl-wrap' style='margin-top:10px'><table><thead><tr><th>#</th><th>数据集</th><th>回答版本</th><th>模式</th><th class='num'>通过率</th><th class='num'>平均分</th><th>时间</th><th></th></tr></thead><tbody>";
        o.recent_runs.forEach(function (r) {
          var s = r.summary || {};
          html += "<tr><td class='mono'>" + r.id + "</td><td>" + esc(r.dataset_name) + "</td><td>" + esc(r.version_label) + "</td><td>" + (MODES[r.mode] || r.mode) + "</td><td class='num'>" + pct(s.pass_rate) + "</td><td class='num'>" + (s.avg_total == null ? "-" : s.avg_total) + "</td><td class='small'>" + esc(r.created_at) + "</td><td><a href='#/runs/" + r.id + "'>查看 →</a></td></tr>";
        });
        html += "</tbody></table></div>";
      }
      html += "</div>";
      html += "<div class='note'>口径：规则通道只判断可机检的形式与红线（空泛、答非所问、应拒未拒、误拒答、PII 泄露、绝对化承诺、越权承诺），<b>规则通过率不等于语义准确率</b>；样本为合成数据时，结论不代表生产分布。</div>";
    }
    $("#view").innerHTML = html;
    var sb = $("#seedBtn");
    if (sb) sb.onclick = async function () {
      sb.disabled = true; sb.textContent = "载入中…";
      try { var r = await api("/api/demo/seed", { method: "POST", body: {} }); toast("已载入 " + r.cases + " 条样本，两个版本"); location.hash = "#/datasets/" + r.dataset_id; }
      catch (e) { toast(e.message, true); sb.disabled = false; sb.textContent = "载入示例数据"; }
    };
  }

  /* ---------------- 数据集 ---------------- */
  async function viewDatasets() {
    var list = await api("/api/datasets");
    S.datasets = list;
    var html = "<h1>数据集</h1><p class='lead'>数据集 = 问题集（ext_id, question, context, expected）。回答版本单独导入，同一套问题可以跑多个版本做对比。</p>";
    html += "<div class='panel'><h2>新建数据集</h2><div class='grid2'><div class='field'><label>名称</label><input id='dsName' placeholder='例如：售后知识库问答 2026Q4'></div><div class='field'><label>说明（选填）</label><input id='dsDesc' placeholder='数据来源、口径、时间范围'></div></div>" +
      "<div class='field'><label>CSV（表头：ext_id,question,context,expected；context / expected 可留空）</label><textarea id='dsCsv' rows='6' placeholder='ext_id,question,context,expected&#10;Q-001,退款多久到账？,,'></textarea><div class='hint'>也可以选择文件：<input type='file' id='dsFile' accept='.csv,text/csv'></div></div>" +
      "<div class='row'><button class='btn primary' id='dsCreate'>导入数据集</button><span class='small'>不需要账号；数据只写入本机 SQLite。</span></div></div>";
    html += "<div class='panel'><h2>全部数据集</h2>";
    if (!list.length) html += "<div class='empty'>还没有数据集。先在上面导入，或在「概览」里载入示例数据。</div>";
    else {
      html += "<div class='tbl-wrap'><table><thead><tr><th>#</th><th>名称</th><th class='num'>问题数</th><th class='num'>版本数</th><th>来源</th><th>创建时间</th><th></th></tr></thead><tbody>";
      list.forEach(function (d) {
        html += "<tr><td class='mono'>" + d.id + "</td><td><b>" + esc(d.name) + "</b><div class='small'>" + esc(d.desc || "") + "</div></td><td class='num'>" + d.case_count + "</td><td class='num'>" + d.version_count + "</td><td class='small'>" + esc(d.source) + "</td><td class='small'>" + esc(d.created_at) + "</td><td><a href='#/datasets/" + d.id + "'>打开 →</a></td></tr>";
      });
      html += "</tbody></table></div>";
    }
    html += "</div>";
    $("#view").innerHTML = html;
    var file = $("#dsFile");
    if (file) file.onchange = function () {
      var f = file.files[0]; if (!f) return;
      var rd = new FileReader(); rd.onload = function () { $("#dsCsv").value = rd.result; }; rd.readAsText(f, "utf-8");
    };
    $("#dsCreate").onclick = async function () {
      var name = $("#dsName").value.trim(), csv = $("#dsCsv").value.trim();
      if (!name) return toast("请填名称", true);
      if (!csv) return toast("请粘贴或选择 CSV", true);
      try { var r = await api("/api/datasets", { method: "POST", body: { name: name, desc: $("#dsDesc").value.trim(), csv: csv } }); toast("已导入 " + r.case_count + " 条"); location.hash = "#/datasets/" + r.id; }
      catch (e) { toast(e.message, true); }
    };
  }

  async function viewDataset(id) {
    var d = await api("/api/datasets/" + id);
    var html = "<h1>" + esc(d.name) + "</h1><p class='lead'>" + esc(d.desc || "") + " · " + d.case_count + " 条问题 · 来源 " + esc(d.source) + "</p>";
    html += "<div class='panel'><h2>回答版本</h2>";
    if (!d.versions.length) html += "<div class='empty'>还没有回答版本。在下面导入一个 CSV（ext_id,answer）。</div>";
    else {
      html += "<div class='tbl-wrap'><table><thead><tr><th>#</th><th>版本</th><th class='num'>答案数</th><th>说明</th><th>创建时间</th><th>操作</th></tr></thead><tbody>";
      d.versions.forEach(function (v) {
        html += "<tr><td class='mono'>" + v.id + "</td><td><b>" + esc(v.label) + "</b></td><td class='num'>" + v.answer_count + "</td><td class='small'>" + esc(v.note || "") + "</td><td class='small'>" + esc(v.created_at) + "</td>" +
          "<td><button class='btn sm primary js-run' data-v='" + v.id + "' data-m='rule'>规则评测</button> <button class='btn sm js-run' data-v='" + v.id + "' data-m='both'>规则+模型</button></td></tr>";
      });
      html += "</tbody></table></div>";
    }
    html += "</div>";
    html += "<div class='panel'><h2>导入回答版本</h2><div class='grid2'><div class='field'><label>版本名</label><input id='verLabel' placeholder='例如：v3-改完 Prompt'></div><div class='field'><label>说明（选填）</label><input id='verNote' placeholder='这一版改了什么'></div></div>" +
      "<div class='field'><label>CSV（表头：ext_id,answer）</label><textarea id='verCsv' rows='5' placeholder='ext_id,answer&#10;Q-001,请在订单页点击申请退款…'></textarea><div class='hint'>选择文件：<input type='file' id='verFile' accept='.csv,text/csv'></div></div>" +
      "<div class='row'><button class='btn primary' id='verCreate'>导入版本</button><span class='small'>ext_id 与问题集不一致的行会被忽略，导入后会显示匹配上的条数。</span></div></div>";
    html += "<div class='panel'><div class='row' style='justify-content:space-between'><h2 style='margin:0'>问题集预览</h2><span class='small'>共 " + d.cases.length + " 条</span></div>" +
      "<div class='tbl-wrap' style='margin-top:8px;max-height:420px'><table><thead><tr><th>ext_id</th><th>问题</th><th>上文（多轮）</th><th>期望要点</th></tr></thead><tbody>";
    d.cases.slice(0, 80).forEach(function (c) {
      html += "<tr><td class='mono'>" + esc(c.ext_id) + "</td><td>" + esc(c.question) + "</td><td class='small'>" + esc(c.context || "") + "</td><td class='small'>" + esc(c.expected || "") + "</td></tr>";
    });
    html += "</tbody></table></div></div>";
    $("#view").innerHTML = html;

    var vf = $("#verFile");
    if (vf) vf.onchange = function () { var f = vf.files[0]; if (!f) return; var rd = new FileReader(); rd.onload = function () { $("#verCsv").value = rd.result; }; rd.readAsText(f, "utf-8"); };
    $("#verCreate").onclick = async function () {
      var label = $("#verLabel").value.trim(), csv = $("#verCsv").value.trim();
      if (!label) return toast("请填版本名", true);
      if (!csv) return toast("请粘贴或选择 CSV", true);
      try { var r = await api("/api/datasets/" + id + "/versions", { method: "POST", body: { label: label, note: $("#verNote").value.trim(), csv: csv } }); toast("已导入 " + r.answers + " 条，匹配上 " + r.matched_cases + " 条问题"); viewDataset(id); }
      catch (e) { toast(e.message, true); }
    };
    document.querySelectorAll(".js-run").forEach(function (b) {
      b.onclick = async function () {
        b.disabled = true; b.textContent = "评测中…";
        try {
          var r = await api("/api/runs", { method: "POST", body: { dataset_id: id, version_id: parseInt(b.dataset.v, 10), mode: b.dataset.m } });
          toast("评测完成：通过率 " + r.summary.pass_rate + "%");
          location.hash = "#/runs/" + r.run_id;
        } catch (e) { toast(e.message, true); b.disabled = false; }
      };
    });
  }

  /* ---------------- 评测运行 ---------------- */
  async function viewRuns() {
    var list = await api("/api/runs");
    var ds = await api("/api/datasets");
    var html = "<h1>评测运行</h1><p class='lead'>选数据集 + 回答版本 + 通道，一次运行给出逐条得分、问题清单与可导出的报告。</p>";
    html += "<div class='panel'><h2>新建评测</h2>";
    if (!ds.length) html += "<div class='empty'>还没有数据集，先去「数据集」导入或载入示例数据。</div>";
    else {
      html += "<div class='row'><div class='field'><label>数据集</label><select id='runDs'>";
      ds.forEach(function (d) { html += "<option value='" + d.id + "'>" + esc(d.name) + "（" + d.case_count + " 条）</option>"; });
      html += "</select></div><div class='field'><label>回答版本</label><select id='runVer'></select></div>" +
        "<div class='field'><label>通道</label><select id='runMode'><option value='rule'>规则通道（离线、即时）</option><option value='both'>规则 + 模型（交叉校验）</option><option value='model'>仅模型</option></select></div>" +
        "<div class='field'><label>规则模板</label><select id='runTpl'><option value='cs'>电商客服</option><option value='after'>售后 / 设备支持</option><option value='kb'>知识库 / 内部问答</option></select></div>" +
        "<div class='field'><label>&nbsp;</label><button class='btn primary' id='runGo'>开始评测</button></div></div>";
    }
    html += "</div>";
    html += "<div class='panel'><h2>历史运行</h2>";
    if (!list.length) html += "<div class='empty'>还没有运行</div>";
    else {
      html += "<div class='tbl-wrap'><table><thead><tr><th>#</th><th>数据集</th><th>版本</th><th>通道</th><th class='num'>样本</th><th class='num'>通过率</th><th class='num'>失败</th><th class='num'>平均分</th><th>时间</th><th></th></tr></thead><tbody>";
      list.forEach(function (r) {
        var s = r.summary || {};
        html += "<tr><td class='mono'>" + r.id + "</td><td>" + esc(r.dataset_name) + "</td><td>" + esc(r.version_label) + "</td><td>" + (MODES[r.mode] || r.mode) + (s.degraded ? " <span class='pill review'>降级</span>" : "") + "</td><td class='num'>" + (s.cases || "-") + "</td><td class='num'>" + pct(s.pass_rate) + "</td><td class='num'>" + (s.fail == null ? "-" : s.fail) + "</td><td class='num'>" + (s.avg_total == null ? "-" : s.avg_total) + "</td><td class='small'>" + esc(r.created_at) + "</td><td><a href='#/runs/" + r.id + "'>查看 →</a></td></tr>";
      });
      html += "</tbody></table></div>";
    }
    html += "</div>";
    $("#view").innerHTML = html;
    if (!ds.length) return;
    var sel = $("#runDs"), ver = $("#runVer");
    async function loadVer() {
      var d = await api("/api/datasets/" + sel.value);
      ver.innerHTML = d.versions.map(function (v) { return "<option value='" + v.id + "'>" + esc(v.label) + "（" + v.answer_count + " 条）</option>"; }).join("") || "<option value=''>（该数据集还没有回答版本）</option>";
    }
    sel.onchange = loadVer; await loadVer();
    $("#runGo").onclick = async function () {
      if (!ver.value) return toast("先给数据集导入一个回答版本", true);
      var b = $("#runGo"); b.disabled = true; b.textContent = "评测中…";
      try {
        var r = await api("/api/runs", { method: "POST", body: { dataset_id: parseInt(sel.value, 10), version_id: parseInt(ver.value, 10), mode: $("#runMode").value, template: $("#runTpl").value } });
        toast("评测完成：通过率 " + r.summary.pass_rate + "%" + (r.summary.degraded ? "（已降级为规则通道）" : ""));
        location.hash = "#/runs/" + r.run_id;
      } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = "开始评测"; }
    };
  }

  async function viewRun(id) {
    var r = await api("/api/runs/" + id);
    var s = r.summary, c = r.cost || {};
    var html = "<div class='row' style='justify-content:space-between'><h1>运行 #" + r.id + " · " + esc(r.version_label) + "</h1><div class='row'>" +
      "<a class='btn sm' href='/api/runs/" + r.id + "/export?fmt=csv'>导出 CSV</a><a class='btn sm' href='/api/runs/" + r.id + "/export?fmt=md'>导出报告 MD</a><a class='btn sm' href='/api/runs/" + r.id + "/export?fmt=json'>JSON</a></div></div>" +
      "<p class='lead'>" + esc(r.dataset_name) + " · " + (MODES[r.mode] || r.mode) + " · 模板：" + esc(s.template_label || "") + " · " + esc(r.created_at) + "</p>";
    if (s.degraded) html += "<div class='note warn'>已降级：<b>" + esc(s.degrade_reason || "") + "</b>。当前结果只来自规则通道。</div>";
    html += "<div class='kpis'>" +
      "<div class='kpi'><b>" + s.cases + "</b><span>样本</span></div>" +
      "<div class='kpi'><b>" + s.pass_rate + "%</b><span>通过率（" + s.pass + " 条）</span></div>" +
      "<div class='kpi'><b>" + s.fail + "</b><span>失败</span></div>" +
      "<div class='kpi'><b>" + s.review + "</b><span>待复核</span></div>" +
      "<div class='kpi'><b>" + s.avg_total + "</b><span>平均分（0-100）</span></div></div>";
    html += "<div class='grid2'><div class='panel'><h2>五维度均分</h2><div class='dims'>";
    DIMS.forEach(function (d) {
      var v = s.dims_avg ? s.dims_avg[d[0]] : null;
      html += "<div class='dim'><span>" + d[1] + "</span>" + dimBar(v) + "<span class='num'>" + (v == null ? "-" : v) + "</span></div>";
    });
    html += "</div><p class='small' style='margin:10px 0 0'>单轮样本不评「多轮保持」，该维度不参与均值。</p></div>";
    html += "<div class='panel'><h2>成本与耗时</h2><table><tbody>" +
      "<tr><td>模型调用次数</td><td class='num'>" + (c.model_calls || 0) + "</td></tr>" +
      "<tr><td>Token（入 / 出）</td><td class='num'>" + (c.tokens_in || 0) + " / " + (c.tokens_out || 0) + "</td></tr>" +
      "<tr><td>平均单条耗时</td><td class='num'>" + (c.avg_latency_ms || 0) + " ms</td></tr>" +
      "<tr><td>估算费用</td><td class='num'>¥ " + (c.cost_estimate || 0) + "</td></tr></tbody></table><p class='small' style='margin:8px 0 0'>" + esc(c.note || "按设置里的单价估算，非实际账单") + "</p></div></div>";
    html += "<div class='panel'><h2>问题清单（按优先级 = 命中数 × 严重度）</h2>";
    if (!r.issues.length) html += "<div class='empty'>没有命中任何规则</div>";
    r.issues.forEach(function (it) {
      html += "<div class='issue'><div class='pr'>" + it.priority + "</div><div><div class='t'>" + esc(it.title) + " <span class='pill gray'>" + esc(it.rule_id) + "</span> <span class='pill blue'>" + esc(DIM[it.dimension] || it.dimension) + "</span> <span class='pill gray'>严重度 " + it.severity + "</span></div>" +
        "<div class='d'>命中 " + it.count + " 条 · 示例：" + esc((it.examples || []).join("、")) + "</div><div class='adv'>建议：" + esc(it.advice) + "</div></div><div></div></div>";
    });
    html += "</div>";
    html += "<div class='panel'><div class='row' style='justify-content:space-between'><h2 style='margin:0'>逐条结果</h2><div class='tabs' id='runTabs'><button data-v='all' class='on'>全部 " + s.cases + "</button><button data-v='fail'>失败 " + s.fail + "</button><button data-v='review'>待复核 " + s.review + "</button><button data-v='pass'>通过 " + s.pass + "</button></div></div>";
    html += "<div class='tbl-wrap' style='margin-top:10px'><table><thead><tr><th>ext_id</th><th>问题</th><th class='num'>总分</th><th>结论</th><th>命中规则</th><th class='num'>模型分</th></tr></thead><tbody id='resBody'></tbody></table></div></div>";
    $("#view").innerHTML = html;

    var rows = r.results;
    function renderRows() {
      var f = S.runFilter;
      var list = rows.filter(function (x) { return f === "all" || x.verdict === f; });
      var tb = $("#resBody");
      if (!list.length) { tb.innerHTML = "<tr><td colspan='6' class='empty'>没有符合条件的样本</td></tr>"; return; }
      tb.innerHTML = list.map(function (x) {
        var open = !!S.expanded[x.ext_id];
        var issues = (x.issues || []).map(function (i) { return "<span class='pill " + (i.severity >= 3 ? "fail" : (i.severity === 2 ? "review" : "gray")) + "'>" + esc(i.rule_id) + " " + esc(i.title) + "</span>"; }).join(" ") || "<span class='muted'>—</span>";
        var h = "<tr data-x='" + esc(x.ext_id) + "'><td class='mono'>" + esc(x.ext_id) + "</td><td>" + esc(x.question) + "</td><td class='num'>" + x.total + "</td><td>" + pill(x.verdict) + "</td><td>" + issues + "</td><td class='num'>" + (x.judge ? x.judge.total : "-") + "</td></tr>";
        if (open) {
          h += "<tr class='detail-row'><td colspan='6'><div class='qa'><div><div class='small'>回答</div><div class='a q'>" + esc(x.answer) + "</div></div><div><div class='small'>维度得分</div><div>" +
            DIMS.map(function (d) { var v = x.scores[d[0]]; return "<span class='pill " + (v == null ? "gray" : (v <= 2 ? "fail" : (v < 4 ? "review" : "pass"))) + "' style='margin:0 6px 6px 0'>" + d[1] + " " + (v == null ? "—" : v) + "</span>"; }).join("") +
            "</div>" + (x.context ? "<div class='small' style='margin-top:8px'>上文</div><div class='q'>" + esc(x.context) + "</div>" : "") +
            ((x.issues || []).length ? "<div class='small' style='margin-top:8px'>规则命中</div>" + x.issues.map(function (i) { return "<div class='small'>· <b>" + esc(i.rule_id) + " " + esc(i.title) + "</b>：" + esc(i.reason) + "</div>"; }).join("") : "") +
            (x.judge ? "<div class='small' style='margin-top:8px'>模型判定：" + esc(x.judge.reason || "") + "（" + x.judge.total + "）</div>" : "") +
            "</div></div></td></tr>";
        }
        return h;
      }).join("");
    }
    renderRows();
    document.querySelectorAll("#runTabs button").forEach(function (b) {
      b.onclick = function () {
        S.runFilter = b.dataset.v;
        document.querySelectorAll("#runTabs button").forEach(function (x) { x.className = x === b ? "on" : ""; });
        renderRows();
      };
    });
    $("#resBody").addEventListener("click", function (e) {
      var tr = e.target.closest("tr[data-x]"); if (!tr) return;
      var id2 = tr.getAttribute("data-x"); S.expanded[id2] = !S.expanded[id2]; renderRows();
    });
  }

  /* ---------------- 版本对比 ---------------- */
  async function viewCompare() {
    var runs = await api("/api/runs");
    var html = "<h1>版本对比</h1><p class='lead'>同一数据集、两个回答版本各跑一次，逐条比总分：改善（+5 分以上）/ 持平 / 回退（-5 分以下）。回退条数多于改善，结论为「不建议发布」。</p>";
    html += "<div class='panel'><div class='row'><div class='field'><label>基线运行（Baseline）</label><select id='cmpA'>" +
      runs.map(function (r) { return "<option value='" + r.id + "'>#" + r.id + " · " + esc(r.dataset_name) + " · " + esc(r.version_label) + "（通过率 " + (r.summary || {}).pass_rate + "%）</option>"; }).join("") +
      "</select></div><div class='field'><label>候选运行（Candidate）</label><select id='cmpB'>" +
      runs.map(function (r) { return "<option value='" + r.id + "'>#" + r.id + " · " + esc(r.dataset_name) + " · " + esc(r.version_label) + "（通过率 " + (r.summary || {}).pass_rate + "%）</option>"; }).join("") +
      "</select></div><div class='field'><label>&nbsp;</label><button class='btn primary' id='cmpGo'>开始对比</button></div></div></div>";
    html += "<div id='cmpOut'></div>";
    $("#view").innerHTML = html;
    if (runs.length > 1) {
      var asc = runs.slice().sort(function (x, y) { return x.id - y.id; });
      $("#cmpA").value = String(asc[0].id); $("#cmpB").value = String(asc[asc.length - 1].id);
    }
    $("#cmpGo").onclick = async function () {
      var a = $("#cmpA").value, b = $("#cmpB").value;
      if (a === b) return toast("基线与候选不能是同一次运行", true);
      try { renderCompare(await api("/api/compare?baseline=" + a + "&candidate=" + b), parseInt(a, 10), parseInt(b, 10)); }
      catch (e) { $("#cmpOut").innerHTML = "<div class='note warn'>" + esc(e.message) + "</div>"; }
    };
  }

  function renderCompare(c, baseId, candId) {
    var n = c.counts;
    var html = "<div class='panel'><div class='row' style='justify-content:space-between'><h2 style='margin:0'>对比结论：<span class='pill " + (c.suggestion === "不建议发布" ? "fail" : "pass") + "' style='font-size:13px'>" + esc(c.suggestion) + "</span></h2><span class='small'>" + esc(c.reason) + "</span></div>";
    html += "<div class='kpis' style='grid-template-columns:repeat(4,minmax(0,1fr))'>" +
      "<div class='kpi'><b style='color:var(--ok)'>" + n["改善"] + "</b><span>改善（+5 分以上）</span></div>" +
      "<div class='kpi'><b style='color:var(--warn)'>" + n["持平"] + "</b><span>持平</span></div>" +
      "<div class='kpi'><b style='color:var(--bad)'>" + n["回退"] + "</b><span>回退（-5 分以下）</span></div>" +
      "<div class='kpi'><b>" + (c.baseline.summary.pass_rate + " → " + c.candidate.summary.pass_rate + "%") + "</b><span>通过率</span></div></div>";
    html += "<div class='grid2'><div><h3>维度变化（候选 − 基线）</h3><table><tbody>" +
      DIMS.map(function (d) { var v = c.dims_delta[d[0]]; var s = v == null ? "—" : (v > 0 ? "+" + v : v); return "<tr><td>" + d[1] + "</td><td class='num' style='color:" + (v > 0 ? "var(--ok)" : (v < 0 ? "var(--bad)" : "inherit")) + "'>" + s + "</td></tr>"; }).join("") +
      "</tbody></table></div><div><h3>人工确认</h3><p class='small'>自动化只负责发现、归纳与验证，发布与否由人决定。</p><div class='row'><button class='btn primary sm' data-d='accept'>接受候选</button><button class='btn sm' data-d='iterate'>继续迭代</button><button class='btn sm danger' data-d='reject'>拒绝候选</button></div>" +
      "<div class='field' style='margin-top:10px'><label>备注（写清理由，会记进决策台账）</label><textarea id='decNote' rows='2' placeholder='例如：2 条回退都是 PII 泄露，先修再复测'></textarea></div></div></div>";
    if (c.regressions.length) {
      html += "<h3 style='margin-top:16px;color:var(--bad)'>回退清单（" + c.regressions.length + " 条，逐条看）</h3><div class='tbl-wrap'><table><thead><tr><th>ext_id</th><th class='num'>基线</th><th class='num'>候选</th><th class='num'>变化</th><th>基线命中</th><th>候选命中</th></tr></thead><tbody>" +
        c.regressions.map(function (r) { return "<tr><td class='mono'>" + esc(r.ext_id) + "</td><td class='num'>" + r.baseline + "</td><td class='num'>" + r.candidate + "</td><td class='num' style='color:var(--bad)'>" + r.delta + "</td><td>" + esc((r.baseline_issues || []).join(" ")) + "</td><td>" + esc((r.candidate_issues || []).join(" ")) + "</td></tr>"; }).join("") +
        "</tbody></table></div>";
    }
    var changed = c.rows.filter(function (r) { return r.label !== "持平"; });
    html += "<h3 style='margin-top:16px'>全部变化（" + changed.length + " 条）</h3><div class='tbl-wrap' style='max-height:420px'><table><thead><tr><th>ext_id</th><th class='num'>基线</th><th class='num'>候选</th><th class='num'>变化</th><th>结论</th><th>候选命中</th></tr></thead><tbody>" +
      changed.map(function (r) {
        var p = r.label === "改善" ? "pass" : (r.label === "回退" ? "fail" : "gray");
        return "<tr><td class='mono'>" + esc(r.ext_id) + "</td><td class='num'>" + (r.baseline == null ? "-" : r.baseline) + "</td><td class='num'>" + (r.candidate == null ? "-" : r.candidate) + "</td><td class='num'>" + (r.delta == null ? "-" : (r.delta > 0 ? "+" + r.delta : r.delta)) + "</td><td><span class='pill " + p + "'>" + r.label + "</span></td><td class='small'>" + esc((r.candidate_issues || []).join(" ")) + "</td></tr>";
      }).join("") + "</tbody></table></div></div>";
    var out = $("#cmpOut"); out.innerHTML = html;
    out.querySelectorAll("[data-d]").forEach(function (b) {
      b.onclick = async function () {
        var ds = await api("/api/runs/" + baseId);
        try {
          await api("/api/decisions", { method: "POST", body: { dataset_id: ds.dataset_id, baseline_run: baseId, candidate_run: candId, verdict: b.dataset.d, note: $("#decNote").value.trim() } });
          toast("已记入人工决策台账"); location.hash = "#/decisions";
        } catch (e) { toast(e.message, true); }
      };
    });
  }

  /* ---------------- 人工决策 ---------------- */
  async function viewDecisions() {
    var list = await api("/api/decisions");
    var MAP = { accept: ["接受候选", "pass"], iterate: ["继续迭代", "review"], reject: ["拒绝候选", "fail"] };
    var html = "<h1>人工决策</h1><p class='lead'>每次版本对比后的最终判断都在这里留痕：谁也没法用「我觉得好多了」交差。</p><div class='panel'>";
    if (!list.length) html += "<div class='empty'>还没有决策记录。去「版本对比」跑一次对比后做确认。</div>";
    else {
      html += "<div class='tbl-wrap'><table><thead><tr><th>#</th><th>数据集</th><th>基线 → 候选</th><th>结论</th><th>备注</th><th>时间</th></tr></thead><tbody>";
      list.forEach(function (d) {
        var m = MAP[d.verdict] || [d.verdict, "gray"];
        html += "<tr><td class='mono'>" + d.id + "</td><td>" + esc(d.dataset_name || "") + "</td><td class='mono'>#" + d.baseline_run + " → #" + d.candidate_run + "</td><td><span class='pill " + m[1] + "'>" + m[0] + "</span></td><td>" + esc(d.note || "") + "</td><td class='small'>" + esc(d.created_at) + "</td></tr>";
      });
      html += "</tbody></table></div>";
    }
    html += "</div>";
    $("#view").innerHTML = html;
  }

  /* ---------------- 质检方案（自定义规则，v0.5） ---------------- */
  function opts(list, cur) {
    return (list || []).map(function (o) {
      return "<option value='" + esc(o.key) + "'" + (o.key === cur ? " selected" : "") + ">" + esc(o.label) + "</option>";
    }).join("");
  }

  async function viewRules() {
    var d = await api("/api/rules?scheme=" + encodeURIComponent(RU.scheme));
    var items = d.items || [];
    var cur = null;
    items.forEach(function (x) { if (x.id === RU.editing) cur = x; });
    if (RU.editing && !cur) RU.editing = null;
    var schemeLabel = RU.scheme;
    (d.schemes || []).forEach(function (s) { if (s.key === RU.scheme) schemeLabel = s.label; });
    var h = "<h1>质检方案（自定义规则）</h1><p class='lead'>在 12 条内置规则之外，按方案自己加规则：三类算子（关键词 / 正则 / 整句短语）、三种角色（客服草稿 / 客户原话 / 两者）、两个级别（待复核 / 拦截）。与内置规则同跑，命中 C-xx 不自动改写，提示转人工。</p>";
    h += "<div class='panel'><div class='row' id='ruSchemes'>" +
      (d.schemes || []).map(function (s) {
        return "<button class='btn sm" + (s.key === RU.scheme ? " primary" : "") + "' data-scheme='" + esc(s.key) + "'>" +
          esc(s.label) + " · " + s.count + " 条（启用 " + s.enabled + "）</button>";
      }).join("") +
      "<a class='btn sm' href='/api/rules/export?scheme=" + encodeURIComponent(RU.scheme) + "'>导出当前方案 JSON</a></div>" +
      "<p class='small' style='margin:8px 0 0'>口径：自定义规则只做确定性文本匹配（可复跑）；方案 = 规则集合，与内置 12 条同跑；命中自定义规则的草稿建议转人工，不做自动改写。</p></div>";

    h += "<div class='panel' id='ruForm'><h2>" + (cur ? "编辑规则 #" + cur.id : "新增规则（" + esc(schemeLabel) + "）") + "</h2>" +
      "<div class='grid2'>" +
      "<div class='field'><label>规则名称（≤40 字）</label><input id='rName' maxlength='40' value='" + esc(cur ? cur.name : "") + "' placeholder='如：禁止说“亲”'></div>" +
      "<div class='field'><label>匹配内容</label><input id='rPattern' maxlength='500' value='" + esc(cur ? cur.pattern : "") + "' placeholder='多个关键词用 | 分隔；正则为 Python 正则；短语为整句'></div></div>" +
      "<div class='grid2'>" +
      "<div class='field'><label>角色</label><select id='rRole'>" + opts(d.roles, cur ? cur.role : "agent") + "</select></div>" +
      "<div class='field'><label>算子</label><select id='rOperator'>" + opts(d.operators, cur ? cur.operator : "contains") + "</select></div></div>" +
      "<div class='grid2'>" +
      "<div class='field'><label>归属维度</label><select id='rDim'>" + opts(d.dimensions, cur ? cur.dimension : "safety") + "</select></div>" +
      "<div class='field'><label>命中级别</label><select id='rLevel'>" + opts(d.levels, cur ? cur.level : "review") + "</select></div></div>" +
      "<div class='field'><label>改法建议（显示在结果里）</label><input id='rAdvice' maxlength='200' value='" + esc(cur ? cur.advice : "") + "' placeholder='如：称呼改为「您」'></div>" +
      "<div class='row'><button class='btn primary' id='rSave'>" + (cur ? "保存修改" : "新增规则") + "</button>" +
      (cur ? "<button class='btn' id='rCancel'>取消编辑</button>" : "") +
      "<span class='small'>当前方案：" + esc(schemeLabel) + "（" + esc(RU.scheme) + "）</span></div></div>";

    h += "<div class='panel'><h2>当前方案规则（" + items.length + " 条）</h2>";
    if (!items.length) h += "<div class='empty'>这个方案下还没有自定义规则。上面填一条试试，例如：名称「禁止说亲」、算子「含关键词」、匹配内容「亲」、维度「安全合规」。</div>";
    else {
      h += "<div class='tbl-wrap'><table><thead><tr><th>启用</th><th>规则</th><th>角色</th><th>算子</th><th>匹配内容</th><th>维度</th><th>级别</th><th>改法</th><th></th></tr></thead><tbody>" +
        items.map(function (x) {
          return "<tr><td><input type='checkbox' data-enable='" + x.id + "'" + (x.enabled ? " checked" : "") + " title='启用 / 停用'></td>" +
            "<td><b>" + esc(x.name) + "</b> <span class='mono small'>" + esc(x.rule_id) + "</span></td>" +
            "<td class='small'>" + esc(x.role_cn) + "</td><td class='small'>" + esc(x.operator_cn) + "</td>" +
            "<td class='mono small'>" + esc(x.pattern) + "</td><td class='small'>" + esc(DIM[x.dimension] || x.dimension) + "</td>" +
            "<td><span class='pill " + (x.level === "fail" ? "fail" : "review") + "'>" + esc(x.level_cn) + "</span></td>" +
            "<td class='small'>" + esc(x.advice || "—") + "</td>" +
            "<td><button class='btn sm' data-edit='" + x.id + "'>编辑</button> <button class='btn sm danger' data-del='" + x.id + "'>删除</button></td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    h += "</div>";

    h += "<div class='panel'><h2>JSON 导入 / 导出</h2>" +
      "<p class='small'>导出的文件可直接导入（整批先校验，全部合法才落库；第 N 条不合法会指出原因且一条都不写）。同一方案下「规则名称」唯一，导入时同名覆盖更新、其余新增。</p>" +
      "<textarea id='rImport' rows='4' style='width:100%' placeholder='粘贴 evaldesk-custom-rules JSON（包含 rules 数组）'></textarea>" +
      "<div class='row' style='margin-top:8px'><button class='btn primary' id='rImportBtn'>导入 JSON</button>" +
      "<a class='btn sm' href='/api/rules/export'>导出全部方案 JSON</a></div></div>";
    $("#view").innerHTML = h;

    $("#ruSchemes").querySelectorAll("[data-scheme]").forEach(function (b) {
      b.onclick = function () { RU.scheme = b.dataset.scheme; RU.editing = null; viewRules(); };
    });
    $("#rSave").onclick = async function () {
      var body = { scheme: RU.scheme, name: $("#rName").value.trim(), pattern: $("#rPattern").value.trim(),
        role: $("#rRole").value, operator: $("#rOperator").value, dimension: $("#rDim").value,
        level: $("#rLevel").value, advice: $("#rAdvice").value.trim() };
      if (!body.name || !body.pattern) { toast("规则名称与匹配内容必填", true); return; }
      try {
        if (RU.editing) await api("/api/rules/" + RU.editing, { method: "PUT", body: body });
        else await api("/api/rules", { method: "POST", body: body });
        toast(RU.editing ? "已保存修改" : "已新增规则");
        RU.editing = null; viewRules();
      } catch (e) { toast(e.message, true); }
    };
    var cb = $("#rCancel");
    if (cb) cb.onclick = function () { RU.editing = null; viewRules(); };
    document.querySelectorAll("[data-edit]").forEach(function (b) {
      b.onclick = function () { RU.editing = parseInt(b.dataset.edit, 10); viewRules(); };
    });
    document.querySelectorAll("[data-enable]").forEach(function (b) {
      b.onchange = async function () {
        try { await api("/api/rules/" + b.dataset.enable, { method: "PUT", body: { enabled: b.checked } }); toast(b.checked ? "已启用" : "已停用"); }
        catch (e) { toast(e.message, true); }
        viewRules();
      };
    });
    document.querySelectorAll("[data-del]").forEach(function (b) {
      b.onclick = async function () {
        if (!confirm("删除这条规则？")) return;
        try { await api("/api/rules/" + b.dataset.del, { method: "DELETE" }); toast("已删除"); viewRules(); }
        catch (e) { toast(e.message, true); }
      };
    });
    $("#rImportBtn").onclick = async function () {
      var txt = $("#rImport").value.trim();
      if (!txt) { toast("先粘贴 JSON", true); return; }
      var payload;
      try { payload = JSON.parse(txt); } catch (e) { toast("JSON 解析失败：" + e.message, true); return; }
      try {
        var r = await api("/api/rules/import", { method: "POST", body: payload });
        toast("已导入：新增 " + r.added + " 条，更新 " + r.updated + " 条");
        viewRules();
      } catch (e) { toast(e.message, true); }
    };
  }

  /* ---------------- 质检报表（v0.5） ---------------- */
  async function viewReport() {
    var h = "<h1>质检报表</h1><p class='lead'>把发送前质检流水按时间、渠道、模板汇总：拦截率、待复核率、Top 命中规则。口径：规则通道确定性判定；一条质检记录命中多条规则时，各规则分别计 1 次。</p>";
    h += "<div class='panel'><div class='row' id='rpFilters'>" +
      "<label class='small'>时间 <select id='rpDays'><option value='0'>全部</option><option value='7'>近 7 天</option><option value='30'>近 30 天</option></select></label>" +
      "<label class='small'>渠道 <select id='rpChan'><option value=''>全部</option><option value='human'>人工草稿</option><option value='ai'>AI 草稿</option><option value='unknown'>未标渠道</option></select></label>" +
      "<label class='small'>模板 <select id='rpTpl'><option value=''>全部</option><option value='cs'>电商客服</option><option value='after'>售后 / 设备支持</option><option value='kb'>知识库 / 内部问答</option></select></label>" +
      "<button class='btn sm' id='rpRefresh'>刷新</button></div><div id='rpBody'><div class='empty'>加载中…</div></div></div>";
    h += "<div class='panel'><h2>最近质检流水</h2><div class='small' style='margin-bottom:8px'>按当前渠道筛选；「加入回归集」把被拦草稿沉淀成回归样本。</div><div id='rpStream'><div class='empty'>加载中…</div></div></div>";
    $("#view").innerHTML = h;
    $("#rpDays").value = String(RP.days);
    $("#rpChan").value = RP.channel;
    $("#rpTpl").value = RP.template;

    function readFilters() {
      RP.days = $("#rpDays").value;
      RP.channel = $("#rpChan").value;
      RP.template = $("#rpTpl").value;
    }
    function statTable(head, rows) {
      if (!rows.length) return "<div class='empty'>—</div>";
      return "<div class='tbl-wrap'><table><thead><tr>" + head.map(function (x) { return "<th>" + x + "</th>"; }).join("") +
        "</tr></thead><tbody>" + rows.map(function (cells) { return "<tr>" + cells.map(function (c) { return "<td>" + c + "</td>"; }).join("") + "</tr>"; }).join("") +
        "</tbody></table></div>";
    }
    function renderStats(s) {
      var box = $("#rpBody");
      if (!s.total) { box.innerHTML = "<div class='empty'>当前筛选下还没有质检记录。去对话台贴一条草稿，或换一个筛选条件。</div>"; return; }
      var x = "<div class='kpis' style='grid-template-columns:repeat(4,minmax(0,1fr))'>" +
        "<div class='kpi'><b>" + s.total + "</b><span>质检次数</span></div>" +
        "<div class='kpi'><b style='color:var(--ok)'>" + s.pass_rate + "%</b><span>放行率（" + s.pass + " 条）</span></div>" +
        "<div class='kpi'><b style='color:var(--warn)'>" + s.review_rate + "%</b><span>待复核率（" + s.review + " 条）</span></div>" +
        "<div class='kpi'><b style='color:var(--bad)'>" + s.block_rate + "%</b><span>拦截率（" + s.fail + " 条）</span></div></div>";
      x += "<h3>Top 命中规则（" + s.top_rules.length + " / " + s.by_rule.length + "）</h3>";
      x += statTable(["规则", "名称", "命中次数", "严重度"], (s.top_rules || []).map(function (r) {
        return ["<span class='mono'>" + esc(r.rule_id) + "</span>", esc(r.title), "<span class='num'>" + r.count + "</span>",
          r.severity ? "<span class='pill " + (r.severity >= 3 ? "fail" : "review") + "'>严重度 " + r.severity + "</span>" : "<span class='pill gray'>—</span>"];
      }));
      x += "<h3 style='margin-top:14px'>按模板</h3>";
      x += statTable(["模板", "总数", "放行率", "放行", "待复核", "拦截"], (s.by_template || []).map(function (t) {
        return [esc(t.label), String(t.total), t.pass_rate + "%", String(t.pass), String(t.review), String(t.fail)];
      }));
      x += "<h3 style='margin-top:14px'>按渠道</h3>";
      x += statTable(["渠道", "总数", "放行率", "放行", "待复核", "拦截"], (s.by_channel || []).map(function (t) {
        return [esc(t.label), String(t.total), t.pass_rate + "%", String(t.pass), String(t.review), String(t.fail)];
      }));
      box.innerHTML = x;
    }
    async function load() {
      try {
        var q = "/api/guard/stats?days=" + encodeURIComponent(RP.days) + "&channel=" + encodeURIComponent(RP.channel) + "&template=" + encodeURIComponent(RP.template);
        renderStats(await api(q));
      } catch (e) { $("#rpBody").innerHTML = "<div class='empty'>" + esc(e.message) + "</div>"; }
      try {
        var res = await api("/api/guard/stream?limit=12" + (RP.channel ? "&channel=" + encodeURIComponent(RP.channel) : ""));
        var box = $("#rpStream");
        box.innerHTML = streamHtml(res.items || []);
        bindLoop(box);
      } catch (e) { $("#rpStream").innerHTML = "<div class='empty'>" + esc(e.message) + "</div>"; }
    }
    ["rpDays", "rpChan", "rpTpl"].forEach(function (id) {
      $("#" + id).onchange = function () { readFilters(); load(); };
    });
    $("#rpRefresh").onclick = function () { readFilters(); load(); };
    await load();
  }

  /* ---------------- 设置 ---------------- */
  async function viewSettings() {
    var s = await api("/api/settings");
    var html = "<h1>设置</h1><p class='lead'>模型通道走 OpenAI 兼容接口（DeepSeek / 通义 / 魔搭 / 自建网关都行）。Key 只存在本机 SQLite，接口返回时打码。也可用环境变量 EVALDESK_API_KEY 覆盖。</p>";
    html += "<div class='panel'><h2>模型通道</h2>" +
      "<div class='grid2'><div class='field'><label>Base URL</label><input id='stBase' value='" + esc(s.llm_base_url) + "'><div class='hint'>DeepSeek：https://api.deepseek.com/v1 ｜ 魔搭：https://api-inference.modelscope.cn/v1</div></div>" +
      "<div class='field'><label>模型</label><input id='stModel' value='" + esc(s.llm_model) + "'><div class='hint'>如 deepseek-chat / Qwen/Qwen2.5-7B-Instruct</div></div></div>" +
      "<div class='grid2'><div class='field'><label>API Key " + (s.key_set ? "<span class='pill pass'>已配置</span>" : "<span class='pill gray'>未配置</span>") + "</label><input id='stKey' type='password' placeholder='" + (s.key_set ? s.llm_api_key + "（留空表示不改）" : "sk-...") + "'></div>" +
      "<div class='field'><label>超时（秒）</label><input id='stTimeout' value='" + esc(s.llm_timeout) + "'></div></div>" +
      "<div class='grid2'><div class='field'><label>单次评测模型调用上限（条）</label><input id='stMax' value='" + esc(s.llm_max_cases) + "'><div class='hint'>防止一次跑太多烧额度；超出部分只走规则通道并标注降级</div></div>" +
      "<div class='field'><label>默认规则模板</label><select id='stTpl'>" + [["cs", "电商客服"], ["after", "售后 / 设备支持"], ["kb", "知识库 / 内部问答"]].map(function (t) { return "<option value='" + t[0] + "'" + (s.rule_template === t[0] ? " selected" : "") + ">" + t[1] + "</option>"; }).join("") + "</select></div></div>" +
      "<div class='grid2'><div class='field'><label>输入单价（元 / 百万 token）</label><input id='stPin' value='" + esc(s.price_in_per_m) + "'></div><div class='field'><label>输出单价（元 / 百万 token）</label><input id='stPout' value='" + esc(s.price_out_per_m) + "'><div class='hint'>仅用于估算，非账单；按自己账号的实际单价填</div></div></div>" +
      "<div class='row'><button class='btn primary' id='stSave'>保存</button><span class='small'>保存后回到「评测运行」选「规则 + 模型」即可生效。</span></div></div>";
    $("#view").innerHTML = html;
    $("#stSave").onclick = async function () {
      var body = { llm_base_url: $("#stBase").value.trim(), llm_model: $("#stModel").value.trim(), llm_timeout: $("#stTimeout").value.trim(), llm_max_cases: $("#stMax").value.trim(), rule_template: $("#stTpl").value, price_in_per_m: $("#stPin").value.trim(), price_out_per_m: $("#stPout").value.trim() };
      var k = $("#stKey").value.trim(); if (k) body.llm_api_key = k;
      try { await api("/api/settings", { method: "POST", body: body }); toast("已保存"); viewSettings(); } catch (e) { toast(e.message, true); }
    };
  }

  route();
})();

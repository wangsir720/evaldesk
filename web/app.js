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
  var CRUMB = { guard: "发送前质检台", bench: "回归台", connect: "接入", settings: "设置", datasets: "数据集", runs: "评测运行", compare: "版本对比", decisions: "人工决策", overview: "概览" };
  function route() {
    var h = (location.hash || "#/guard").replace(/^#\//, "");
    var parts = h.split("/");
    var name = parts[0] || "guard";
    if (name === "guide") { location.replace("#/guard"); return; }
    var id = parts[1] ? parseInt(parts[1], 10) : null;
    var links = document.querySelectorAll("#nav a");
    for (var i = 0; i < links.length; i++) {
      links[i].className = links[i].getAttribute("data-r") === name ? "on" : "";
    }
    $("#crumb").textContent = CRUMB[name] || "发送前质检台";
    var view = $("#view");
    api("/api/settings").then(function (s) {
      var b = $("#llmBadge");
      b.className = "badge " + (s.key_set ? "ok" : "warn");
      b.textContent = s.key_set ? "模型通道：已配置（" + (s.llm_model || "") + "）" : "模型通道：未配置（仅规则）";
    }).catch(function () {});
    view.innerHTML = '<div class="empty">加载中…</div>';
    var fn = ({ guard: viewGuard, bench: viewBench, connect: viewConnect, overview: viewOverview, datasets: function () { return id ? viewDataset(id) : viewDatasets(); }, runs: function () { return id ? viewRun(id) : viewRuns(); }, compare: viewCompare, decisions: viewDecisions, settings: viewSettings })[name] || viewGuard;
    Promise.resolve(fn(id)).catch(function (e) { view.innerHTML = '<div class="note warn">加载失败：' + esc(e.message) + "</div>"; });
  }
  window.addEventListener("hashchange", route);

  /* ---------------- 发送前质检台（默认首页） ---------------- */
  function streamHtml(items) {
    if (!items.length) return "<div class='empty'>还没有记录。跑一次检查就会出现在这里。</div>";
    return "<div class='tbl-wrap'><table><thead><tr><th>时间</th><th>问题</th><th>草稿</th><th class='num'>分</th><th>结果</th><th>处置</th><th></th></tr></thead><tbody>" +
      items.map(function (x) {
        var d = x.draft || "";
        return "<tr><td class='small mono'>" + esc((x.created_at || "").slice(11)) + "</td>" +
          "<td class='small'>" + esc((x.question || "（无）").slice(0, 22)) + "</td>" +
          "<td class='small'>" + esc(d.slice(0, 30)) + (d.length > 30 ? "…" : "") + "</td>" +
          "<td class='num'>" + x.score + "</td><td><span class='pill " + x.verdict + "'>" + esc(x.label || VERD[x.verdict] || x.verdict) + "</span></td>" +
          "<td class='small'>" + esc(x.action_cn || x.action) + "</td>" +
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

  async function viewGuard() {
    var data = await api("/api/demo/dialogues");
    var scenes = data.scenes || [];
    var st = { si: 0 };

    var html = "<div class='row between' style='align-items:flex-start'><div><h1>发送前质检台</h1>" +
      "<p class='lead' style='margin-bottom:0'>客服 / AI 的一条回复，<b>发出前</b>先过一遍：能不能发、哪句有问题、怎么改、要不要转人工。" +
      "<span class='small'>规则通道离线可跑、零 Key；被拦记录自动进下方流水，可一键回流成回归样本。</span></p></div>" +
      "<span class='pill gray'>合成示例 · 自建口径</span></div>";

    html += "<div class='guard-grid'>" +
      "<section class='panel'>" +
      "<div class='row between'><h2 style='margin:0'>客服工位</h2><span class='small'>预置场景，点一下切换</span></div>" +
      "<div class='tabs' id='gTabs' style='margin-top:8px'></div>" +
      "<div class='field'><label>用户问题（可留空；整段粘贴对话时自动拆）</label><input id='gQ' placeholder='例如：订单 4871 什么时候能退款？'></div>" +
      "<div class='field'><label>本轮草稿（发出前送检）</label><textarea id='gDraft' rows='4' placeholder='客服/ AI 准备发出的这句话…&#10;也可以整段粘贴：&#10;用户：…&#10;客服：…'></textarea></div>" +
      "<div class='row'><button class='btn primary' id='gCheck'>发送前检查</button>" +
      "<label class='chk'><input type='checkbox' id='gModel'> 模型通道（可选，未配置 Key 自动降级）</label>" +
      "<button class='btn sm' id='gClear'>清空重写</button></div>" +
      "<div class='hint' style='margin-top:6px'>判分口径：规则通道确定性打分（0-100）；模型通道只在规则不放行时加严，异常按 fail-open 降级。</div>" +
      "</section>" +
      "<section class='panel' id='gResult'><div class='empty'>点左侧「发送前检查」出结论</div></section>" +
      "</div>";

    html += "<div class='panel'><div class='row between'><h2 style='margin:0'>最近拦截流水</h2><span class='small' id='gStreamNote'></span></div>" +
      "<div id='gStream'><div class='empty'>加载中…</div></div></div>";

    $("#view").innerHTML = html;

    function renderTabs() {
      var box = $("#gTabs");
      if (!box) return;
      box.innerHTML = scenes.map(function (s, i) {
        return "<button data-i='" + i + "' class='" + (i === st.si ? "on" : "") + "'>" + esc(s.title) + "</button>";
      }).join("");
      box.querySelectorAll("button").forEach(function (b) {
        b.onclick = function () { useScene(parseInt(b.dataset.i, 10)); };
      });
    }

    function useScene(i) {
      st.si = i;
      var s = scenes[i];
      $("#gQ").value = s.question || "";
      $("#gDraft").value = s.v1 || "";
      renderTabs();
      runCheck(s.v1 || "");
    }

    function renderResult(r) {
      var cls = r.verdict;
      var out = "<div class='gscore'><span class='big " + cls + "'>" + r.score + "</span>" +
        "<span class='pill " + cls + "'>" + esc(r.label) + "</span>" +
        "<span class='small' style='margin-left:auto'>" + r.latency_ms + " ms · " +
        (r.engine === "rule+model" ? "规则 + 模型" : "规则通道") + (r.degraded ? " · 已降级" : "") + "</span></div>";
      if (r.degraded) out += "<div class='note warn' style='margin:8px 0'>" + esc(r.degrade_reason || "模型通道已降级") + "</div>";
      if (r.model) out += "<div class='note' style='margin:8px 0'>模型通道 " + r.model.total + " 分 · " + (VERD[r.model.verdict] || r.model.verdict) + (r.model.diverged ? "（双通道分歧 ≥ 20 分）" : "") + "：" + esc(r.model.reason || "") + "</div>";

      if (!r.hits.length) {
        out += "<div class='ghit ok'><div class='t'><b>未命中任何红线</b></div><div class='d'>五维度满足可放行条件。</div></div>";
      } else {
        out += "<div class='small' style='margin:12px 0 6px'>命中 " + r.hits.length + " 条</div>";
        out += r.hits.map(function (h) {
          return "<div class='ghit s" + h.severity + "'><div class='t'><b>" + esc(h.rule_id) + " " + esc(h.title) + "</b>" +
            "<span class='pill gray'>严重度 " + h.severity + "</span></div>" +
            (h.span ? "<div class='span'>命中原文：「" + esc(h.span) + "」</div>" : "") +
            "<div class='d'>为什么：" + esc(h.why) + "</div><div class='adv'>改法：" + esc(h.fix) + "</div></div>";
        }).join("");
      }

      if (r.rewrite) {
        out += "<div class='rewrite'><div class='small'>改写建议" +
          (r.rewrite_source_label ? "（" + esc(r.rewrite_source_label) + "）" : "") +
          (r.rewrite_score != null ? " · 复评 " + r.rewrite_score + " 分 / " + (VERD[r.rewrite_verdict] || r.rewrite_verdict) : "") + "</div>" +
          "<div class='rwtext'>" + esc(r.rewrite) + "</div></div>";
      } else if (r.rewrite_note) {
        out += "<div class='note' style='margin:8px 0'>" + esc(r.rewrite_note) + "</div>";
      }

      out += "<div class='row' style='margin-top:10px'>";
      if (r.verdict === "pass") {
        out += "<button class='btn primary' data-act='sent'>放行并发送</button>";
      } else if (r.rewrite) {
        out += "<button class='btn primary' data-act='adopted'>采用改写并发送</button><button class='btn' data-act='handoff'>转人工</button>";
      } else {
        out += "<button class='btn' data-act='handoff'>转人工</button>";
      }
      out += "<button class='btn sm' data-act='false_positive'>误报</button></div>";
      $("#gResult").innerHTML = out;

      $("#gResult").querySelectorAll("[data-act]").forEach(function (b) {
        b.onclick = async function () {
          if (b.dataset.act === "adopted") { $("#gDraft").value = r.rewrite; }
          try {
            var res = await api("/api/guard/accept", { method: "POST", body: { id: r.id, action: b.dataset.act } });
            toast("已记：" + res.action_cn);
            refreshStream();
          } catch (e) { toast(e.message, true); }
        };
      });
    }

    async function runCheck(draftOverride) {
      var draft = (draftOverride != null ? draftOverride : $("#gDraft").value).trim();
      if (!draft) { toast("先写一条草稿，或点上面的场景", true); return; }
      var sc = scenes[st.si] || {};
      var body = { template: sc.template || "cs", use_model: $("#gModel").checked, source: "ui" };
      if (/用户[：:]/.test(draft) && /客服[：:]/.test(draft)) {
        body.text = draft;
      } else {
        body.draft = draft;
        body.question = ($("#gQ").value || "").trim();
        if (sc.v1 === draft && sc.v2) body.suggest = sc.v2;
      }
      var btn = $("#gCheck"); btn.disabled = true; btn.textContent = "检查中…";
      try {
        var r = await api("/api/guard/draft", { method: "POST", body: body });
        renderResult(r);
        refreshStream();
      } catch (e) { toast(e.message, true); }
      btn.disabled = false; btn.textContent = "发送前检查";
    }

    async function refreshStream() {
      var box = $("#gStream");
      try {
        var res = await api("/api/guard/stream?limit=8");
        var items = res.items || [];
        $("#gStreamNote").textContent = items.length ? ("最近 " + items.length + " 条") : "";
        box.innerHTML = streamHtml(items);
        bindLoop(box);
      } catch (e) { box.innerHTML = "<div class='empty'>" + esc(e.message) + "</div>"; }
    }

    $("#gCheck").onclick = function () { runCheck(); };
    $("#gClear").onclick = function () { $("#gDraft").value = ""; $("#gQ").value = ""; $("#gDraft").focus(); };
    renderTabs();
    refreshStream();
    if (scenes.length) useScene(0);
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

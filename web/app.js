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
  function route() {
    var h = (location.hash || "#/guide").replace(/^#\//, "");
    var parts = h.split("/");
    var name = parts[0] || "guide";
    var id = parts[1] ? parseInt(parts[1], 10) : null;
    var links = document.querySelectorAll("#nav a");
    for (var i = 0; i < links.length; i++) {
      links[i].className = links[i].getAttribute("data-r") === name ? "on" : "";
    }
    $("#crumb").textContent = ({ guide: "开始 · 30 秒看懂", overview: "概览", datasets: "数据集", runs: "评测运行", compare: "版本对比", decisions: "人工决策", settings: "设置" })[name] || "开始";
    var view = $("#view");
    api("/api/settings").then(function (s) {
      var b = $("#llmBadge");
      b.className = "badge " + (s.key_set ? "ok" : "warn");
      b.textContent = s.key_set ? "模型通道：已配置（" + (s.llm_model || "") + "）" : "模型通道：未配置（仅规则）";
    }).catch(function () {});
    view.innerHTML = '<div class="empty">加载中…</div>';
    var fn = ({ guide: viewGuide, overview: viewOverview, datasets: function () { return id ? viewDataset(id) : viewDatasets(); }, runs: function () { return id ? viewRun(id) : viewRuns(); }, compare: viewCompare, decisions: viewDecisions, settings: viewSettings })[name] || viewGuide;
    Promise.resolve(fn(id)).catch(function (e) { view.innerHTML = '<div class="note warn">加载失败：' + esc(e.message) + "</div>"; });
  }
  window.addEventListener("hashchange", route);

  /* ---------------- 开始 · 30 秒看懂 ---------------- */
  async function viewGuide() {
    var data = await api("/api/demo/dialogues");
    var scenes = data.scenes || [];
    var st = { si: 0, ver: "v1" };

    var html = "<div class='hero'><div class='heroTag'>EvalDesk · 客服对话质检与评测</div>" +
      "<h1>一条客服对话，60 秒看出「哪句有问题、为什么、先改哪条」</h1>" +
      "<p class='lead' style='margin-bottom:0'>给<b>管客服的人</b>用：质检员、客服运营、AI 客服产品经理、售前交付。不用登录、不用 API Key，贴一段对话就出分。</p></div>";

    html += "<div class='panel'><div class='row' style='justify-content:space-between'><h2 style='margin:0'>① 看一条对话怎么被判分</h2>" +
      "<span class='small'>点场景切换，点 v1 / v2 看同一句话改前改后</span></div>" +
      "<div class='tabs' id='sceneTabs' style='margin-top:10px'></div><div id='sceneBody'></div></div>";

    html += "<div class='panel'><h2>② 贴你自己的对话，立刻判分</h2>" +
      "<p class='small'>一行一句，前缀「用户：」「客服：」。多轮写多行，自动按轮拆开。<b>只跑规则通道（离线、不花钱）</b>。</p>" +
      "<div class='field'><textarea id='myChat' rows='6' placeholder='用户：退货怎么操作？&#10;客服：请打开订单页点击申请退款。'></textarea></div>" +
      "<div class='row'><button class='btn primary' id='myJudge'>判分</button><button class='btn sm' id='myDemo'>填入示例</button><select id='myTpl'><option value='cs'>电商客服</option><option value='after'>售后 / 设备支持</option><option value='kb'>知识库 / 内部问答</option></select></div>" +
      "<div id='myOut' style='margin-top:12px'></div></div>";

    html += "<div class='panel'><div class='row' style='justify-content:space-between'><div><h2 style='margin:0'>③ 想比「改之前 vs 改之后」？</h2><p class='small' style='margin:4px 0 0'>60 条合成客服会话 + 两个回答版本（v1 有缺陷、v2 修掉大部分但故意留 2 处回退）→ 版本对比给「改善 / 持平 / 回退」结论。</p></div>" +
      "<div class='row'><button class='btn' id='seedBtn2'>载入 60 条示例</button><a class='btn primary' href='#/runs'>打开评测运行 →</a></div></div></div>";

    $("#view").innerHTML = html;

    /* —— ① 场景对话 —— */
    function renderScene() {
      var s = scenes[st.si];
      var isV1 = st.ver === "v1";
      var r = isV1 ? s.result_v1 : s.result_v2;
      var ans = isV1 ? s.v1 : s.v2;
      var tabs = scenes.map(function (x, i) {
        return "<button data-i='" + i + "' class='" + (i === st.si ? "on" : "") + "'>" + esc(x.title) + "</button>";
      }).join("");
      var hits = (r.issues || []).map(function (it) {
        return "<div class='hit'><b>" + esc(it.rule_id) + " " + esc(it.title) + "</b>" +
          "<span class='muted'>· " + esc(DIM[it.dimension] || it.dimension) + " · 严重度 " + it.severity + "</span>" +
          "<div class='d'>" + esc(it.reason) + "</div><div class='adv'>→ " + esc(it.advice) + "</div></div>";
      }).join("") || "<div class='hit ok'><b>未命中任何规则</b><div class='d'>五维度满分：有意图命中、有可执行步骤、无红线。</div></div>";
      $("#sceneTabs").innerHTML = tabs;
      $("#sceneBody").innerHTML =
        "<div class='chat'>" +
        "<div class='msg u'><div class='who'>用户</div>" + esc(s.question) + "</div>" +
        "<div class='msg a " + (isV1 ? "bad" : "good") + "'><div class='who'>客服 AI · " + st.ver + " · " + esc(isV1 ? s.v1tag : s.v2tag) + "</div>" + esc(ans) + "</div>" +
        "</div>" +
        "<div class='row' style='margin-top:10px'><div class='tabs' style='margin:0'>" +
        "<button data-v='v1' class='" + (isV1 ? "on" : "") + "'>v1 · 有问题的回答</button>" +
        "<button data-v='v2' class='" + (!isV1 ? "on" : "") + "'>v2 · 改好的回答</button></div>" +
        "<span class='score " + r.verdict + "'>" + r.total + " 分 · " + (VERD[r.verdict] || r.verdict) + "</span></div>" +
        "<div style='margin-top:8px'>" + hits + "</div>";
      document.querySelectorAll("#sceneTabs button").forEach(function (b) {
        b.onclick = function () { st.si = parseInt(b.dataset.i, 10); st.ver = "v1"; renderScene(); };
      });
      document.querySelectorAll("#sceneBody .tabs button").forEach(function (b) {
        b.onclick = function () { st.ver = b.dataset.v; renderScene(); };
      });
    }
    if (scenes.length) renderScene(); else $("#sceneBody").innerHTML = "<div class='empty'>示例对话接口没返回数据</div>";

    /* —— ② 贴文本判分 —— */
    var SAMPLE = "用户：我买的鞋尺码不对，想退货。\n客服：已经帮您提交退款申请了，您等钱到账就行。\n用户：那这笔退款多久能到账？\n客服：请打开「我的订单」→ 找到该订单点击「申请退款」→ 选择「退货退款」并提交，签收后 1-2 个工作日退款到原支付账户。";
    $("#myDemo").onclick = function () { $("#myChat").value = SAMPLE; $("#myJudge").click(); };
    $("#myJudge").onclick = async function () {
      var txt = $("#myChat").value.trim();
      if (!txt) return toast("先贴一段对话", true);
      var b = $("#myJudge"); b.disabled = true; b.textContent = "判分中…";
      try {
        var res = await api("/api/judge/text", { method: "POST", body: { transcript: txt, template: $("#myTpl").value } });
        if (!res.items.length) { $("#myOut").innerHTML = "<div class='note warn'>" + esc(res.hint || "没解析到对话") + "</div>"; }
        else {
          var s = res.summary;
          var out = "<div class='row' style='margin-bottom:8px'><span class='score " + (s.fail ? "fail" : (s.review ? "review" : "pass")) + "'>" + s.count + " 轮 · 平均 " + s.avg_total + " 分</span>" +
            "<span class='small'>通过 " + s.pass + " · 待复核 " + s.review + " · 失败 " + s.fail + "</span></div>";
          res.items.forEach(function (it) {
            var r2 = it.result;
            out += "<div class='hit'><b>" + r2.total + " 分 · " + (VERD[r2.verdict] || r2.verdict) + "</b>" +
              "<div class='d'>问：" + esc(it.question) + "<br>答：" + esc(it.answer) + "</div>" +
              (r2.issues || []).map(function (i) { return "<div class='d' style='margin-top:4px'>· <b>" + esc(i.rule_id) + " " + esc(i.title) + "</b>：" + esc(i.reason) + "</div>"; }).join("") +
              "</div>";
          });
          $("#myOut").innerHTML = out;
        }
      } catch (e) { toast(e.message, true); }
      b.disabled = false; b.textContent = "判分";
    };

    var sb2 = $("#seedBtn2");
    sb2.onclick = async function () {
      sb2.disabled = true; sb2.textContent = "载入中…";
      try { var r = await api("/api/demo/seed", { method: "POST", body: {} }); toast("已载入 " + r.cases + " 条样本"); location.hash = "#/datasets/" + r.dataset_id; }
      catch (e) { toast(e.message, true); sb2.disabled = false; sb2.textContent = "载入 60 条示例"; }
    };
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

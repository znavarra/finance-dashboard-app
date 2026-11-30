"use strict";

const POLL_MS = 2000;
const DEBOUNCE_MS = 200;

let loaded = null;       // values as last read from the files
let current = null;      // values including unsaved panel edits
let signature = null;
let basis = "nominal";
let requestId = 0;
let debounceTimer = null;
let autoMode = false;
let autoDone = false;
let lastResult = null;
let activeTab = "overview";
let refineStarted = 0;

const $ = (id) => document.getElementById(id);
const fields = () => Array.from(document.querySelectorAll("[data-path]"));
const clone = (value) => JSON.parse(JSON.stringify(value));
const prefersDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;
const isDirty = () => JSON.stringify(current) !== JSON.stringify(loaded);
const roundScaled = (value) => Math.round(value * 1e8) / 1e8;
const percent = (v) => `${Math.round(v * 100)}%`;
const peso = (v) => (v < 0 ? "-₱" : "₱") + Math.abs(Math.round(v)).toLocaleString("en-US");

function pesoShort(v) {
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (abs >= 1e6) return `${sign}₱${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}₱${Math.round(abs / 1e3)}K`;
  return peso(v);
}

function getPath(obj, path) {
  return path.split(".").reduce((o, key) => (o == null ? undefined : o[key]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  const parent = keys.reduce((o, key) => (o[key] ??= {}), obj);
  parent[last] = value;
}

function element(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

function fillForm() {
  for (const input of fields()) {
    const value = getPath(current, input.dataset.path);
    if (input.dataset.list !== undefined) {
      input.value = (value ?? []).join(", ");
    } else if (input.dataset.scale) {
      input.value = value == null ? "" : roundScaled(value * Number(input.dataset.scale));
    } else {
      input.value = value ?? "";
    }
  }
}

function readField(input) {
  const raw = input.value.trim();
  if (input.dataset.text !== undefined) return raw;
  if (input.dataset.list !== undefined) {
    return raw === "" ? [] : raw.split(/[,\s]+/).filter(Boolean).map(Number);
  }
  if (raw === "") return null;
  const number = Number(raw);
  return input.dataset.scale ? roundScaled(number / Number(input.dataset.scale)) : number;
}

function showBanner(kind, messages, actions = []) {
  const banner = $("banner");
  banner.replaceChildren();
  banner.className = kind === "warning" ? "banner warning" : "banner";
  const list = element("ul", {}, ...messages.map((m) => element("li", { text: m })));
  const text = element(
    "div",
    { class: "banner-text" },
    element("strong", { text: kind === "warning" ? "Warning" : "Check these values" }),
    list,
  );
  if (kind !== "warning" && lastResult) {
    text.append(element("div", { text: "Results below are from the last valid values." }));
  }
  banner.append(text);
  for (const [label, handler] of actions) {
    banner.append(element("button", { class: "quiet", text: label, onclick: handler }));
  }
  banner.hidden = false;
}

function clearBanner() {
  $("banner").hidden = true;
}

function notice(title, messages, actions = []) {
  showBanner("warning", messages, [...actions, ["Close", clearBanner]]);
  $("banner").className = "banner";
  $("banner").querySelector("strong").textContent = title;
}

async function runBackup() {
  const response = await window.pywebview.api.backup();
  if (!response.ok) {
    showBanner("critical", response.problems);
    return;
  }
  if (response.shared) {
    notice("Backed up", [`${response.name} is ready. Keep it somewhere safe, such as iCloud Drive.`]);
  } else {
    notice("Backed up", [`Saved ${response.name} to ${response.folder}`], [
      ["Open folder", () => window.pywebview.api.open_folder(response.folder)],
    ]);
  }
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function runRestore(file) {
  if (!file) return;
  if (current && isDirty() && !window.confirm("You have unsaved changes. Restore anyway and lose them?")) return;
  const response = await window.pywebview.api.restore(await readAsBase64(file));
  $("restore-file").value = "";
  if (!response.ok) {
    showBanner("critical", response.problems);
    return;
  }
  await loadFromFiles();
  notice("Restored", [`Loaded ${response.restored.join(", ")} from ${file.name}.`]);
}

function updateActions() {
  const dirty = current !== null && isDirty();
  $("save").disabled = !dirty;
  $("revert").disabled = !dirty;
  $("dirty").textContent = dirty ? "Unsaved changes" : "";
}

function changed() {
  updateActions();
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(runCalculate, DEBOUNCE_MS);
}

function setProgress(value) {
  const bar = $("run-bar");
  bar.hidden = false;
  bar.value = value;
}

function setStatus(text, showBar = false) {
  $("run-text").textContent = text;
  $("run-bar").hidden = !showBar;
  if (!showBar) $("run-bar").value = 0;
}

async function runCalculate() {
  const id = ++requestId;
  const response = await window.pywebview.api.calculate(current, basis, prefersDark());
  if (id !== requestId) return;  // a newer change has already started
  if (!response.ok) {
    setStatus("");
    showBanner("critical", response.problems);
    return;
  }
  clearBanner();
  lastResult = response.result;
  render();
  if (response.result.full) {
    setStatus(`${response.result.paths.toLocaleString("en-US")} paths`);
    reportAuto();
  } else {
    runRefine(id);
  }
}

async function runRefine(id) {
  setStatus(`Preview of ${lastResult.paths.toLocaleString("en-US")} paths, refining`, true);
  refineStarted = performance.now();
  const response = await window.pywebview.api.refine(current, basis, prefersDark());
  if (id !== requestId || response.cancelled) return;
  if (!response.ok) {
    setStatus("");
    showBanner("critical", response.problems);
    return;
  }
  lastResult = response.result;
  setStatus(`${lastResult.paths.toLocaleString("en-US")} paths`);
  render();
  reportAuto();
}

const isNarrow = () => window.matchMedia("(max-width: 820px)").matches;

function plot(id, figure) {
  const config = { displaylogo: false, responsive: true, modeBarButtonsToRemove: ["lasso2d", "select2d"] };
  let layout = figure.layout;
  if (isNarrow()) {
    // Small screens: tighter margins and labels, and no hover toolbar.
    layout = clone(layout);
    layout.margin = { ...layout.margin, l: Math.min(layout.margin?.l ?? 60, 110), r: Math.min(layout.margin?.r ?? 40, 40) };
    layout.font = { ...layout.font, size: 11 };
    if (layout.annotations) layout.annotations = layout.annotations.filter((a) => a.xref === "paper");
    config.displayModeBar = false;
  }
  return Plotly.react(id, figure.data, layout, config);
}

function render() {
  if (!lastResult) return;
  if (activeTab === "overview") renderOverview(lastResult);
  if (activeTab === "strategies") renderStrategies(lastResult);
  if (activeTab === "home") renderHome(lastResult);
  if (activeTab === "loans") renderLoans(lastResult);
  if (activeTab === "vehicles") renderVehicles(lastResult);
}

const yearText = (y) => (y === null ? "Not within horizon" : `Year ${y}`);

function table(id, header, rows) {
  const head = element("thead", {}, element("tr", {}, ...header.map((h) => element("th", { text: h }))));
  const body = element("tbody", {}, ...rows.map((cells) => element(
    "tr", cells.class ? { class: cells.class } : {},
    ...(cells.cells ?? cells).map((c) => (c instanceof Node ? c : element("td", { text: c ?? "–" }))),
  )));
  $(id).replaceChildren(head, body);
}

function fillSelect(select, options, fallback) {
  const previous = select.value || fallback;
  select.replaceChildren(...options.map(([value, text]) => element("option", { value, text })));
  select.value = options.some(([v]) => v === previous) ? previous : options[0]?.[0] ?? "";
}

function renderHome(result) {
  const housing = result.housing;
  if (!housing) return;
  const spread = housing.spreads[housing.scenario];
  $("home-notice").textContent =
    `Home prices follow simulated inflation ${spread >= 0 ? "plus" : "minus"} ${Math.abs(spread * 100).toFixed(1)}% a year ` +
    `(${housing.scenario} scenario), with yearly variation. Each year, a purchase happens if your accessible ` +
    "investments cover the down payment and costs, and payments fit your limit. Values are " +
    (result.basis === "real" ? "in today's pesos." : "in future pesos.");

  $("home-tiles").replaceChildren(...housing.options.map((o) => element("div", { class: "tile" },
    element("div", { class: "tile-label", text: o.name }),
    element("div", { class: "tile-value", text: o.kind === "rent" ? pesoShort(o.asap.first_cost ?? 0) + "/mo" : yearText(o.asap.earliest_year) }),
    element("p", {
      class: "tile-note",
      text: o.kind === "rent"
        ? `${percent(o.asap.short)} of paths run short of cash`
        : `Median year able to buy. ${percent(o.asap.affordable)} of paths can by the end.`,
    }),
  )));

  plot("chart-home-curve", housing.figures.curve);
  plot("chart-home-range", housing.figures.range);

  const worth = (r) => `${pesoShort(r.p50)} (${pesoShort(r.p10)} to ${pesoShort(r.p90)})`;
  const rows = [
    { class: "is-baseline", cells: ["Stay as you are", "–", worth(housing.stay), "–", "–",
      `${peso(lastResult.monthly_rent)} rent`, "–", "–"] },
    ...housing.options.map((o) => [
      o.name,
      o.asap.earliest_year === null
        ? `Not within horizon (${percent(o.asap.affordable)} of paths)`
        : `Year ${o.asap.earliest_year} median, ${percent(o.asap.affordable)} by the end`,
      worth(o.asap), percent(o.asap.beats_stay), pesoShort(o.asap.difference.p50),
      o.asap.first_cost === null ? "–" : peso(o.asap.first_cost),
      o.asap.rate_after === null ? "–" : percent(o.asap.rate_after), percent(o.asap.short),
    ]),
  ];
  fillTable($("home-body"), rows);

  fillSelect($("home-year-option"), housing.options.map((o) => [o.id, o.name]), housing.options[0]?.id);
  renderHomeYears(result);

  const scenarioRows = housing.options.filter((o) => o.scenarios);
  if (!scenarioRows.length) {
    $("home-scenario-note").textContent = "Available after the full run finishes.";
    $("home-scenario-table").replaceChildren();
  } else {
    $("home-scenario-note").textContent = "Median year able to buy, and median net worth at the end, buying as soon as affordable.";
    const names = Object.keys(housing.spreads);
    table("home-scenario-table",
      ["Option", ...names.map((n) => `${n[0].toUpperCase()}${n.slice(1)}: inflation ${housing.spreads[n] >= 0 ? "+" : ""}${(housing.spreads[n] * 100).toFixed(1)}%`)],
      scenarioRows.map((o) => [o.name, ...names.map((n) => `${yearText(o.scenarios[n].earliest_year)}, ${pesoShort(o.scenarios[n].p50)}`)]),
    );
  }
}

function renderHomeYears(result) {
  const option = result.housing.options.find((o) => o.id === $("home-year-option").value);
  if (!option?.by_year) {
    $("home-year-note").textContent = "Available after the full run finishes.";
    $("home-year-table").replaceChildren();
    return;
  }
  $("home-year-note").textContent =
    "If you can't afford it that year, you keep renting. Compared with staying as you are, on the same paths.";
  table("home-year-table",
    ["Buy in", "Able to that year", "Median net worth at the end", "Beats staying", "Median difference", "Monthly cost", "Ran short"],
    option.by_year.map((r) => [
      `Year ${r.year}`, percent(r.affordable), pesoShort(r.p50), percent(r.beats_stay),
      pesoShort(r.difference.p50), r.first_cost === null ? "–" : peso(r.first_cost), percent(r.short),
    ]),
  );
}

async function renderLoans(result) {
  const buyOptions = current.housing.options.filter((o) => o.kind === "buy");
  fillSelect($("loan-option"), buyOptions.map((o) => [o.id, o.name]), buyOptions[0]?.id);
  const response = await window.pywebview.api.home_loans(current, $("loan-option").value || null);
  if (response.ok && response.result.option) {
    const r = response.result;
    const priced = r.rows.filter((row) => !row.pending);
    const shared = priced.length
      ? priced[0].flags.filter((f) => priced.every((row) => row.flags.includes(f)))
      : [];
    const allStale = priced.length && priced.every((row) => row.stale);
    $("loan-note").textContent =
      `${r.option.name} at ${pesoShort(r.option.price)} after the listing discount, at today's price. ` +
      `"If 2 points higher" is the payment if the rate rises by ${(r.stress_rise * 100).toFixed(0)} points when the fixed period ends. ` +
      "Loans are ranked by their yearly cost with fees in that case, so a long fixed rate is not penalized against a short one. " +
      "Rates set by amount or by term are fixed for the whole loan." +
      (shared.length ? ` For every loan: ${shared.join(". ")}.` : "") +
      (allStale ? " ⚠ All rates are older than your stale limit, so check them with the lenders." : "");
    for (const row of priced) row.flags = row.flags.filter((f) => !shared.includes(f));
    if (allStale) for (const row of priced) row.stale = false;
    table("loan-table",
      ["Loan", "Fixed for", "Rate", "Term", "Loan amount", "Down payment", "Monthly payment", "If 2 points higher",
       `Owed after ${r.horizon} years`, "Cost a year, rate unchanged", "Cost a year, if rates rise", "Notes"],
      r.rows.map((row) => row.pending
        ? [row.name, "–", "–", "–", "–", "–", "–", "–", "–", "–", "–", element("td", { class: "notes-cell", text: "Waiting for details" })]
        : [element("td", { text: row.name, title: row.note }), `${row.fix_years} yr`,
           `${(row.rate * 100).toFixed(2)}%${row.tiered ? " avg" : ""}`, `${row.term_years} yr`,
           pesoShort(row.amount), pesoShort(row.down_payment), peso(row.payment), peso(row.stressed_payment),
           pesoShort(row.balance_horizon), `${(row.effective_rate * 100).toFixed(2)}%`,
           `${(row.effective_rate_stressed * 100).toFixed(2)}%`,
           element("td", { class: row.stale ? "notes-cell flag" : "notes-cell",
             text: [...(row.stale ? ["⚠ Check this rate"] : []), ...row.flags].join(". ") || "–" })]),
    );
  }

  const car = result.loans.car;
  $("car-note").textContent = car.amount
    ? `A ${pesoShort(car.price)} car, wanting to borrow ${pesoShort(car.amount)}. Some loans cap the amount, so the rest is cash. ` +
      "Add-on rates are charged on the full amount for the whole term, so their true yearly rate is much higher."
    : "No home option includes a car.";
  table("car-table", ["Loan", "Term", "Quoted rate", "True yearly rate", "Borrowed", "Cash needed", "Monthly payment", "Total interest", "Notes"],
    car.rows.map((r) => r.pending
      ? [r.name, "–", "–", "–", "–", "–", "–", "–", element("td", { class: "notes-cell", text: "Waiting for details" })]
      : [r.name, `${r.term_years} yr`, `${(r.quoted_rate * 100).toFixed(2)}%${r.add_on ? " add-on" : ""}`,
        `${(r.true_rate * 100).toFixed(1)}%`, pesoShort(r.amount), pesoShort(r.cash_needed), peso(r.payment), pesoShort(r.interest),
        element("td", { class: r.stale ? "notes-cell flag" : "notes-cell", text: (r.stale ? "⚠ Check this rate. " : "") + r.note })]));

  table("other-loan-table", ["Loan", "Lender", "Rate", "Longest term", "Up to", "Notes"],
    result.loans.other.map((r) => [r.name, element("td", { class: "left", text: r.lender || "–" }),
      r.pending || r.rate_low === null ? "–"
        : r.rate_low === r.rate_high ? `${(r.rate_low * 100).toFixed(2)}%`
        : `${(r.rate_low * 100).toFixed(1)}% to ${(r.rate_high * 100).toFixed(1)}%`,
      r.max_term_years ? `${r.max_term_years} yr` : "–", r.max_amount ? pesoShort(r.max_amount) : "–",
      element("td", { class: "notes-cell", text: r.pending ? "Waiting for details" : r.note })]));

  table("savings-table", ["Vehicle", "Platform", "Median a year", "Low case a year", "Bad-case drop", "Notes"],
    result.savings.map((r) => [r.name, element("td", { class: "left", text: r.platform }), percent(r.median), percent(r.low),
      percent(r.drawdown_worst),
      element("td", { class: r.stale ? "notes-cell flag" : "notes-cell", text: [...(r.stale ? ["⚠ Check this rate"] : []), ...r.flags].join(". ") || "–" })]));

  const platforms = result.platforms;
  if (!platforms) {
    $("platform-note").textContent = "Available after the full run finishes.";
    $("chart-platforms").hidden = true;
    $("platform-table").replaceChildren();
    return;
  }
  const last = Math.max(...platforms.years);
  $("platform-note").textContent =
    `${peso(platforms.deposit)} a month, growing with inflation, into each route on the same simulated S&P 500 paths. ` +
    "Differences come only from fund and trust fees, dividend withholding, trading and currency costs, and deposit fees. " +
    `"Gap to top" is the median shortfall against the highest route after ${last} years. Hover a route for its notes. ` +
    "Fees are from public sources and need confirming. Paying a fixed fee per deposit favors depositing less often.";
  $("chart-platforms").hidden = false;
  plot("chart-platforms", platforms.figure);
  table("platform-table",
    ["Route", "Fees a year", "Withholding a year", "Buy or sell", "Per deposit",
     ...platforms.years.map((y) => `${y} years`), "Gap to top", "US estate tax"],
    platforms.rows.map((r) => [element("td", { text: r.name, title: `${r.platform}. ${r.note}` }),
      `${(r.annual_fee * 100).toFixed(2)}%`, `${(r.withholding_drag * 100).toFixed(2)}%`,
      `${(r.trade_cost * 100).toFixed(2)}%`, r.deposit_fee ? peso(r.deposit_fee) : "–",
      ...platforms.years.map((y) => pesoShort(r.shown[String(y)])), pesoShort(r.gap),
      r.us_situs ? "Exposed" : "No"]));
}

const HOUSING_SETTINGS = [
  ["price_scenario", "Price scenario", "select", [["low", "Low"], ["base", "Base"], ["high", "High"]]],
  ["price_spreads.low", "Low: growth over inflation (%)", "pct"],
  ["price_spreads.base", "Base: growth over inflation (%)", "pct"],
  ["price_spreads.high", "High: growth over inflation (%)", "pct"],
  ["price_sd", "Yearly price variation (%)", "pct"],
  ["rent_spread", "Rent growth over inflation (%)", "pct"],
  ["payment_limit", "Loan payments up to (% of take-home pay)", "pct"],
  ["spending_cut", "Extra housing cost cut from spending (%)", "pct"],
];

const BUY_FIELDS = [
  ["price", "Asking price (₱)", "peso"],
  ["listing_discount", "Discount from asking (%)", "pct"],
  ["appraisal_shortfall", "Appraisal below price (%)", "pct"],
  ["closing_cost", "Buying costs (%)", "pct"],
  ["selling_cost", "Selling costs (%)", "pct"],
  ["monthly_dues", "Monthly dues (₱)", "peso"],
  ["maintenance_rate", "Maintenance a year (%)", "pct"],
  ["property_tax_rate", "Property tax a year (%)", "pct"],
  ["insurance_rate", "Insurance a year (%)", "pct"],
];

const CAR_FIELDS = [
  ["price", "Car price (₱)", "peso"],
  ["down_rate", "Car down payment (%)", "pct"],
  ["monthly_running", "Running costs a month (₱)", "peso"],
  ["depreciation", "Depreciation a year (%)", "pct"],
];

function control(obj, path, label, kind, choices, onchange) {
  const value = getPath(obj, path);
  if (kind === "select") {
    return labeled(label, selectControl(choices, String(value), (v) => {
      setPath(obj, path, /^\d+$/.test(v) ? Number(v) : v);
      changed();
      if (onchange) onchange();
    }));
  }
  const scale = kind === "pct" ? 100 : 1;
  return labeled(label, element("input", {
    type: "number", step: kind === "pct" ? 0.5 : kind === "peso" ? 1000 : 1,
    value: value == null ? "" : roundScaled(value * scale),
    oninput: (e) => {
      setPath(obj, path, e.target.value === "" ? null : roundScaled(Number(e.target.value) / scale));
      changed();
    },
  }));
}

function loans(purpose) {
  return current.instruments.loans.filter((l) => l.purpose === purpose && l.status !== "pending");
}

function renderHousingEditor() {
  if (!current) return;
  const settings = current.housing.settings;
  $("housing-settings").replaceChildren(...HOUSING_SETTINGS.map(([path, label, kind, choices]) =>
    control(settings, path, label, kind, choices)));

  const options = current.housing.options;
  $("housing-editor").replaceChildren(...options.map((o, index) => {
    const card = element("div", { class: "editor-card" });
    card.append(element("div", { class: "editor-head" },
      element("input", { class: "name", type: "text", value: o.name, ariaLabel: "Option name",
        oninput: (e) => { o.name = e.target.value; changed(); } }),
      element("label", { class: "check" }, element("input", { type: "checkbox", checked: o.enabled !== false,
        onchange: (e) => { o.enabled = e.target.checked; changed(); } }), "In comparison"),
      element("button", { class: "quiet", type: "button", text: "Delete",
        onclick: () => { options.splice(index, 1); changed(); renderHousingEditor(); } }),
    ));
    if (o.kind === "rent") {
      card.append(element("div", { class: "editor-grid" }, control(o, "monthly_rent", "Monthly rent (₱)", "peso")));
      return card;
    }
    card.append(element("div", { class: "editor-grid" }, ...BUY_FIELDS.map(([p, l, k]) => control(o, p, l, k))));
    const homeLoans = loans("home");
    const loan = homeLoans.find((l) => l.id === o.loan) ?? homeLoans[0];
    const fixings = Object.keys(loan?.rates ?? {}).map((y) => [y, `${y} years at ${(loan.rates[y] * 100).toFixed(2)}%`]);
    card.append(element("div", { class: "editor-grid" },
      control(o, "loan", "Home loan", "select", homeLoans.map((l) => [l.id, l.name]), () => {
        const chosen = homeLoans.find((l) => l.id === o.loan);
        o.fix_years = Number(Object.keys(chosen.rates)[0]);
        o.term_years = Math.min(o.term_years ?? chosen.max_term_years, chosen.max_term_years);
        renderHousingEditor();
      }),
      control(o, "fix_years", "Rate fixed for", "select", fixings),
      control(o, "term_years", `Term in years (up to ${loan?.max_term_years ?? "–"})`, "int"),
      labeled("Car", selectControl([["no", "No car"], ["yes", "Needs a car"]], o.car ? "yes" : "no", (v) => {
        if (v === "yes") {
          const carLoan = loans("car")[0];
          o.car = { price: 1200000, down_rate: 0.2, loan: carLoan?.id, term_years: Number(Object.keys(carLoan?.rates ?? { 5: 0 })[0]), monthly_running: 25000, depreciation: 0.15 };
        } else {
          delete o.car;
        }
        changed();
        renderHousingEditor();
      })),
    ));
    if (o.car) {
      const carLoans = loans("car");
      const carLoan = carLoans.find((l) => l.id === o.car.loan) ?? carLoans[0];
      card.append(element("div", { class: "editor-grid" },
        ...CAR_FIELDS.map(([p, l, k]) => control(o.car, p, l, k)),
        control(o.car, "loan", "Car loan", "select", carLoans.map((l) => [l.id, l.name]), renderHousingEditor),
        control(o.car, "term_years", "Car loan term", "select",
          Object.keys(carLoan?.rates ?? {}).map((y) => [y, `${y} years`])),
      ));
    }
    return card;
  }));
}

function newOptionId(base) {
  const taken = new Set(current.housing.options.map((o) => o.id));
  let n = 2;
  while (taken.has(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

async function runExport() {
  if (!lastResult?.full) {
    showBanner("warning", ["Wait for the full run to finish, then export."]);
    return;
  }
  const button = $("export");
  button.disabled = true;
  button.textContent = "Exporting...";
  try {
    const light = await window.pywebview.api.calculate(current, basis, false);
    const f = light.result.figures;
    const h = light.result.housing;
    const figures = {
      net_worth: f.net_worth, range: f.range,
      ...(h ? { housing_curve: h.figures.curve, housing_range: h.figures.range } : {}),
      ...(light.result.platforms ? { platforms: light.result.platforms.figure } : {}),
    };
    const images = {};
    const scratch = element("div", { style: "position:fixed;left:-3000px;top:0;width:1000px;height:450px" });
    document.body.append(scratch);
    for (const [key, figure] of Object.entries(figures)) {
      await Plotly.newPlot(scratch, figure.data, figure.layout, { staticPlot: true });
      images[key] = await Plotly.toImage(scratch, { format: "png", width: 1000, height: 450, scale: 2 });
      Plotly.purge(scratch);
    }
    scratch.remove();
    const loanOption = $("loan-option").value || null;
    const response = await window.pywebview.api.export(current, basis, loanOption, images);
    if (!response.ok) {
      showBanner("critical", response.problems);
      return;
    }
    if (response.shared) {
      notice("Exported", ["The PDF report and a zip of tables are ready."]);
      return;
    }
    notice("Exported", [`Saved a PDF report and CSV files to ${response.folder}`], [
      ["Open folder", () => window.pywebview.api.open_folder(response.folder)],
    ]);
  } finally {
    button.disabled = false;
    button.textContent = "Export";
  }
}

function fillTable(body, rows) {
  body.replaceChildren(...rows.map((cells) => element(
    "tr",
    cells.class ? { class: cells.class } : {},
    ...(cells.cells ?? cells).map((cell) => (cell instanceof Node ? cell : element("td", { text: cell }))),
  )));
}

function renderOverview(result) {
  const { headline, goal } = result;
  const basisWord = result.basis === "real" ? "in today's pesos" : "in future pesos";
  $("hero-label").textContent = `Median net worth at year ${headline.horizon_years}, ${basisWord}`;
  $("hero-number").textContent = pesoShort(headline.median);
  $("hero-range").textContent =
    `80% of simulated paths land between ${pesoShort(headline.p10)} and ${pesoShort(headline.p90)}, using ${result.baseline_name}.`;

  $("goal-label").textContent = `${goal.name}: ${pesoShort(goal.target_amount)} by year ${goal.target_year}`;
  $("goal-value").textContent = percent(goal.success);
  $("goal-note").textContent = `of ${result.paths.toLocaleString("en-US")} simulated paths get there`;
  $("goal-year").textContent = goal.median_year === null ? "Not within horizon" : `Year ${goal.median_year}`;

  const firstYear = result.table[0];
  $("rent-share").textContent = firstYear.expenses > 0
    ? percent((result.monthly_rent * 12 / firstYear.expenses))
    : "–";

  $("notice").textContent =
    `Simulated from market history ${result.window.start.slice(0, 7)} to ${result.window.end.slice(0, 7)}, in pesos. ` +
    "That period was unusually good for US stocks, so see the lower-return check on the Strategies tab.";

  plot("chart-net-worth", result.figures.net_worth);
  plot("chart-income", result.figures.income);
  fillTable($("table-body"), result.table.map((r) => [
    r.year, peso(r.income), peso(r.savings), peso(r.expenses), peso(r.investments), peso(r.net_worth),
  ]));
}

function renderStrategies(result) {
  const { window: w } = result;
  const proxied = w.name === "proxied" ? ", with stand-ins for funds' early years" : ", fund history only";
  $("strategy-notice").textContent =
    `${result.paths.toLocaleString("en-US")} paths per strategy, all on the same simulated markets and salaries. ` +
    `History from ${w.start.slice(0, 7)} to ${w.end.slice(0, 7)}${proxied}. Values are cash if sold, after costs.`;

  plot("chart-range", result.figures.range);

  fillTable($("compare-body"), result.strategies.map((s) => {
    const isBase = s.id === result.baseline;
    return {
      class: isBase ? "is-baseline" : "",
      cells: [
        isBase ? `${s.name} (baseline)` : s.name,
        pesoShort(s.median),
        `${pesoShort(s.p10)} to ${pesoShort(s.p90)}`,
        isBase ? "–" : percent(s.beats_baseline),
        isBase ? "–" : element("td", {
          text: pesoShort(s.difference.p50),
          title: `80% of paths: ${pesoShort(s.difference.p10)} to ${pesoShort(s.difference.p90)}`,
        }),
        `${percent(s.drawdown_median)} / ${percent(s.drawdown_worst)}`,
        percent(s.goal_success),
        s.goal_median_year === null ? "Not within horizon" : `Year ${s.goal_median_year}`,
      ],
    };
  }));

  renderFanPickers(result);
  renderFans(result);
  renderRobustness(result);
  renderCycles(result);
  renderStress(result);

  const notes = [...result.notes];
  if (result.estate_year !== null) {
    notes.unshift(
      `US estate tax: your baseline's US-domiciled holdings pass $${result.estate_threshold.toLocaleString("en-US")} ` +
      `in year ${result.estate_year} on the median path. Confirm this with a tax professional.`,
    );
  }
  $("notes").replaceChildren(...notes.map((text) => element("li", { text })));
}

function renderFanPickers(result) {
  for (const [id, fallback] of [["fan-a", result.baseline], ["fan-b", result.strategies.find((s) => s.id !== result.baseline)?.id]]) {
    const select = $(id);
    const previous = select.value || fallback;
    select.replaceChildren(...result.strategies.map((s) => element("option", { value: s.id, text: s.name })));
    select.value = result.strategies.some((s) => s.id === previous) ? previous : fallback;
  }
}

function renderFans(result) {
  const left = result.figures.fans[$("fan-a").value];
  const right = result.figures.fans[$("fan-b").value];
  if (!left || !right) return;
  const top = (figure) => Math.max(...figure.data[1].y);
  const limit = Math.max(top(left), top(right)) * 1.05;
  for (const [id, figure] of [["chart-fan-a", left], ["chart-fan-b", right]]) {
    const layout = clone(figure.layout);
    layout.yaxis.range = [0, limit];
    layout.margin.r = 16;
    plot(id, { data: figure.data, layout });
  }
}

function renderRobustness(result) {
  const table = $("robustness-table");
  if (!result.robustness) {
    table.replaceChildren();
    $("robustness-note").textContent = "Available after the full run finishes.";
    return;
  }
  $("robustness-note").textContent =
    "Median end value in future pesos, from a smaller run of each. Bold marks the highest in each column. If it moves around, do not read much into the ranking.";
  const variants = result.robustness;
  const head = element("thead", {}, element("tr", {},
    element("th", { text: "Strategy" }),
    ...variants.map((v) => element("th", { text: v.label })),
  ));
  const best = variants.map((v) => Math.max(...v.rows.map((r) => r.median)));
  const rows = variants[0].rows.map((row, i) => element("tr", row.id === result.baseline ? { class: "is-baseline" } : {},
    element("td", { text: row.name }),
    ...variants.map((v, c) => element("td", {
      text: pesoShort(v.rows[i].median),
      class: v.rows[i].median === best[c] ? "best" : "",
    })),
  ));
  table.replaceChildren(head, element("tbody", {}, ...rows));
}

const PHASE_LABELS = { expansion: "Expansion", high_inflation: "High inflation", recession: "Recession" };

function renderCycles(result) {
  const cycles = result.cycles;
  if (!cycles) return;
  const threshold = current.assumptions.cycles?.inflation_threshold ?? 0.05;
  $("cycle-note").textContent =
    (cycles.method === "cycles"
      ? "Simulated markets move between phases, drawing each month from history in the same phase. "
      : "The simulation method in use ignores phases, so this shows only how history splits. Choose Business-cycle bootstrap under Simulation to use them. ") +
    `Recession months are US recessions (NBER). High inflation means a year with Philippine inflation of ${(threshold * 100).toFixed(1)}% or more. ` +
    `Markets are now in ${PHASE_LABELS[cycles.current].toLowerCase()}, so every path starts there. ` +
    "The recession sample is only two episodes, 2008 to 2009 and early 2020, so treat recession results as rough. " +
    "Strategies that switch on the cycle assume you notice a phase after a set number of months. In practice, " +
    "official US recession calls came 8 to 12 months after they started, so short lags flatter these strategies.";
  table("cycle-table",
    ["Phase", "Share of history", "Share of simulated months", "Average length", "S&P 500 in pesos a year", "Inflation"],
    cycles.phases.map((p) => [
      PHASE_LABELS[p.phase], percent(p.share), percent(p.simulated_share),
      `${Math.round(p.average_months)} months`,
      p.return === null ? "–" : percent(p.return), p.inflation === null ? "–" : `${(p.inflation * 100).toFixed(1)}%`,
    ]));

  const scenarios = result.cycle_scenarios;
  if (!scenarios) {
    $("cycle-scenario-note").textContent = "Available after the full run finishes.";
    $("cycle-scenario-table").replaceChildren();
  } else {
    $("cycle-scenario-note").textContent =
      "Median end value in future pesos, with goal success in brackets, from a smaller run of each. " +
      "Months outside the set phases follow the cycle model. Bold marks the highest in each column.";
    const best = scenarios.map((s) => Math.max(...s.rows.map((r) => r.median)));
    const head = element("thead", {}, element("tr", {},
      element("th", { text: "Strategy" }), ...scenarios.map((s) => element("th", { text: s.label }))));
    const body = scenarios[0].rows.map((row, i) => element("tr", row.id === result.baseline ? { class: "is-baseline" } : {},
      element("td", { text: row.name }),
      ...scenarios.map((s, c) => element("td", {
        text: `${pesoShort(s.rows[i].median)} (${percent(s.rows[i].goal)})`,
        class: s.rows[i].median === best[c] ? "best" : "",
      }))));
    $("cycle-scenario-table").replaceChildren(head, element("tbody", {}, ...body));
  }
}

function renderCycleSettings() {
  if (!current) return;
  current.assumptions.cycles ??= {
    inflation_threshold: 0.05, durations: {},
    salary_raise_shift: { expansion: 0, high_inflation: 0.01, recession: -0.03 },
  };
  const cycles = current.assumptions.cycles;
  cycles.durations ??= {};
  cycles.salary_raise_shift ??= {};
  const optional = (obj, key, label) => labeled(label, element("input", {
    type: "number", step: 1, min: 1, placeholder: "From history", value: obj[key] ?? "",
    oninput: (e) => {
      if (e.target.value === "") delete obj[key];
      else obj[key] = Number(e.target.value);
      changed();
    },
  }));
  $("cycle-settings").replaceChildren(
    control(cycles, "inflation_threshold", "High inflation from (% a year)", "pct"),
    ...Object.keys(PHASE_LABELS).map((p) => optional(cycles.durations, p, `${PHASE_LABELS[p]}: average months`)),
    ...Object.keys(PHASE_LABELS).map((p) => control(cycles.salary_raise_shift, p, `${PHASE_LABELS[p]}: raise change (%)`, "pct")),
  );
}

function renderStress(result) {
  const { periods, rows } = result.stress;
  const head = element("thead", {}, element("tr", {},
    element("th", { text: "Strategy" }),
    ...periods.map((p) => element("th", { text: p })),
    element("th", { text: "Worst 12 months in the window" }),
  ));
  const body = rows.map((row) => element("tr", row.id === result.baseline ? { class: "is-baseline" } : {},
    element("td", { text: row.name }),
    ...periods.map((p) => element("td", { text: row.periods[p] === null ? "Not in window" : percent(row.periods[p]) })),
    element("td", { text: percent(row.worst_12_months) }),
  ));
  $("stress-table").replaceChildren(head, element("tbody", {}, ...body));
}

function renderVehicles(result) {
  fillTable($("vehicle-body"), result.catalog.map((v) => {
    let verified = v.last_verified ?? "Never";
    if (v.status === "pending") verified = "Waiting for details";
    else if (v.stale) verified = `⚠ ${verified}, check this rate`;
    return [
      v.name,
      element("td", { class: "left", text: v.platform }),
      element("td", { class: "left", text: v.returns }),
      v.lock_months ? `${v.lock_months} months` : "None",
      element("td", { class: v.stale ? "left flag" : "left", text: verified }),
      element("td", { class: "wrap", text: v.note }),
    ];
  }));
}

function vehicleChoices() {
  return current.instruments.instruments.filter((i) => i.status !== "pending");
}

function selectControl(options, value, onchange) {
  const select = element("select", { onchange: (e) => onchange(e.target.value) });
  select.append(...options.map(([v, text]) => element("option", { value: v, text })));
  select.value = value;
  return select;
}

function weightsEditor(strategy, field, title) {
  const wrap = element("div", { class: "weights" });
  const weights = strategy[field];
  const redraw = () => renderEditor();
  wrap.append(element("div", { class: "weight-total", text: title }));
  for (const vehicle of Object.keys(weights)) {
    wrap.append(element("div", { class: "weight-row" },
      selectControl(vehicleChoices().map((v) => [v.id, v.name]), vehicle, (next) => {
        if (next in weights) return redraw();
        const rebuilt = {};
        for (const [k, w] of Object.entries(weights)) rebuilt[k === vehicle ? next : k] = w;
        strategy[field] = rebuilt;
        changed();
        redraw();
      }),
      element("input", {
        type: "number", step: 1, min: 0, max: 100,
        value: roundScaled(weights[vehicle] * 100),
        ariaLabel: "Weight in percent",
        oninput: (e) => {
          weights[vehicle] = roundScaled(Number(e.target.value) / 100);
          total.textContent = totalText(weights);
          changed();
        },
      }),
      element("button", {
        class: "quiet", type: "button", text: "Remove",
        onclick: () => { delete weights[vehicle]; changed(); redraw(); },
      }),
    ));
  }
  const totalText = (w) => `Total ${roundScaled(Object.values(w).reduce((a, b) => a + b, 0) * 100)}%`;
  const total = element("span", { class: "weight-total", text: totalText(weights) });
  wrap.append(element("div", { class: "weight-row" },
    element("button", {
      class: "quiet", type: "button", text: "Add vehicle",
      onclick: () => {
        const free = vehicleChoices().find((v) => !(v.id in weights));
        if (free) { weights[free.id] = 0; changed(); redraw(); }
      },
    }),
    total,
  ));
  return wrap;
}

function labeled(text, control) {
  return element("label", {}, text, control);
}

function renderEditor() {
  if (!current) return;
  const root = $("strategy-editor");
  const { strategies, baseline } = current.strategies;
  root.replaceChildren(...strategies.map((s, index) => {
    const card = element("div", { class: "editor-card" });
    card.append(element("div", { class: "editor-head" },
      element("input", {
        class: "name", type: "text", value: s.name, ariaLabel: "Strategy name",
        oninput: (e) => { s.name = e.target.value; changed(); },
      }),
      element("label", { class: "check" },
        element("input", {
          type: "checkbox", checked: s.enabled !== false,
          onchange: (e) => { s.enabled = e.target.checked; changed(); },
        }), "In comparison"),
      element("label", { class: "check" },
        element("input", {
          type: "radio", name: "baseline", checked: s.id === baseline,
          onchange: () => { current.strategies.baseline = s.id; changed(); },
        }), "Baseline"),
      element("button", {
        class: "quiet", type: "button", text: "Duplicate",
        onclick: () => {
          const copy = clone(s);
          copy.id = uniqueId(s.id);
          copy.name = `${s.name} copy`;
          strategies.splice(index + 1, 0, copy);
          changed();
          renderEditor();
        },
      }),
      element("button", {
        class: "quiet", type: "button", text: "Delete", disabled: s.id === baseline,
        onclick: () => { strategies.splice(index, 1); changed(); renderEditor(); },
      }),
    ));
    card.append(weightsEditor(s, "weights", "Weights (%)"));
    const glideOn = Boolean(s.glide_to);
    card.append(element("div", { class: "editor-grid" },
      labeled("Weighting", selectControl(
        [["fixed", "Fixed weights"], ["inverse_vol", "Inverse volatility"], ["age", "Safer with age"],
         ["cycle", "Switch with the business cycle"], ["trend", "Switch after losses"]],
        s.policy ?? "fixed",
        (v) => { s.policy = v; addPolicyDefaults(s); changed(); renderEditor(); },
      )),
      labeled("Rebalancing", selectControl(
        [["none", "None"], ["contributions", "New money only"], ["annual", "Annual"], ["threshold", "When drifted"]],
        s.rebalance ?? "none", (v) => { s.rebalance = v; changed(); renderEditor(); },
      )),
      labeled("New money", selectControl(
        [["monthly", "Monthly"], ["annual", "Once a year"]], s.contribution ?? "monthly",
        (v) => { s.contribution = v; changed(); },
      )),
      labeled("Glide before the goal", selectControl(
        [["off", "Off"], ["on", "On"]], glideOn ? "on" : "off",
        (v) => {
          if (v === "on") {
            const tbill = vehicleChoices().find((c) => c.id === "tbill") ?? vehicleChoices()[0];
            s.glide_to = { [tbill.id]: 1 };
            s.glide_months = 36;
          } else {
            delete s.glide_to;
            delete s.glide_months;
          }
          changed();
          renderEditor();
        },
      )),
    ));
    card.append(...policyDetails(s));
    if (s.rebalance === "threshold") {
      card.append(element("div", { class: "editor-grid" }, labeled("Drift band (%)", element("input", {
        type: "number", step: 1, min: 1, value: roundScaled((s.threshold ?? 0.05) * 100),
        oninput: (e) => { s.threshold = roundScaled(Number(e.target.value) / 100); changed(); },
      }))));
    }
    if (glideOn) {
      card.append(weightsEditor(s, "glide_to", "Glide into (%)"));
      card.append(element("div", { class: "editor-grid" }, labeled("Months before the goal", element("input", {
        type: "number", step: 1, min: 1, value: s.glide_months ?? 36,
        oninput: (e) => { s.glide_months = Number(e.target.value); changed(); },
      }))));
    }
    return card;
  }));
}

function defensiveMix() {
  const tbill = vehicleChoices().find((c) => c.id === "tbill") ?? vehicleChoices()[0];
  return { [tbill.id]: 1 };
}

function addPolicyDefaults(s) {
  if (s.policy === "age" && !s.safer_weights) {
    s.safer_weights = defensiveMix();
    s.start_age ??= current.profile.age ?? 30;
    s.end_age ??= 60;
  }
  if (s.policy === "cycle" && !s.phase_weights) {
    s.phase_weights = { recession: defensiveMix() };
    s.signal_lag ??= 3;
  }
  if (s.policy === "trend" && !s.defensive_weights) {
    s.defensive_weights = defensiveMix();
    s.lookback ??= 12;
  }
}

function numberInput(obj, key, label, fallback) {
  return labeled(label, element("input", {
    type: "number", step: 1, min: 0, value: obj[key] ?? fallback,
    oninput: (e) => { obj[key] = Number(e.target.value); changed(); },
  }));
}

function policyDetails(s) {
  const box = (...children) => element("div", { class: "policy-detail" }, ...children);
  if (s.policy === "age") {
    return [box(
      element("div", { class: "editor-grid" },
        numberInput(s, "start_age", "Start moving at age", 30),
        numberInput(s, "end_age", "Fully moved by age", 60)),
      weightsEditor(s, "safer_weights", "Safer mix (%)"),
      element("div", { class: "weight-total", text: current.profile.age
        ? `Your age is ${current.profile.age}, so over the horizon you reach ${current.profile.age + current.assumptions.horizon_years}.`
        : "Add your age under About you to use this." }),
    )];
  }
  if (s.policy === "cycle") {
    const phases = s.phase_weights ?? {};
    const parts = [element("div", { class: "editor-grid" },
      numberInput(s, "signal_lag", "Months before you'd notice a change", 3))];
    for (const phase of ["recession", "high_inflation"]) {
      const on = Boolean(phases[phase]);
      parts.push(element("label", { class: "check" }, element("input", {
        type: "checkbox", checked: on,
        onchange: (e) => {
          if (e.target.checked) phases[phase] = defensiveMix();
          else delete phases[phase];
          s.phase_weights = phases;
          changed();
          renderEditor();
        },
      }), `Different mix in ${PHASE_LABELS[phase].toLowerCase()}`));
      if (on) parts.push(weightsEditor(phases, phase, `${PHASE_LABELS[phase]} mix (%)`));
    }
    parts.push(element("div", { class: "weight-total",
      text: "Expansion uses the weights above. Each switch sells and buys, with costs and tax." }));
    return [box(...parts)];
  }
  if (s.policy === "trend") {
    return [box(
      element("div", { class: "editor-grid" }, numberInput(s, "lookback", "Look back over months", 12)),
      weightsEditor(s, "defensive_weights", "Mix while the main mix is down (%)"),
      element("div", { class: "weight-total", text: "Switches back once the main mix is up over the same period." }),
    )];
  }
  return [];
}

function uniqueId(base) {
  const taken = new Set(current.strategies.strategies.map((s) => s.id));
  let n = 2;
  while (taken.has(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

async function runSweep() {
  const button = $("sweep-run");
  button.disabled = true;
  button.textContent = "Running...";
  setProgress(0);
  const response = await window.pywebview.api.sweep(current, $("sweep-metric").value, prefersDark());
  button.disabled = false;
  button.textContent = "Run weight grid";
  $("run-bar").hidden = true;
  if (!response.ok) {
    showBanner("critical", response.problems);
    return;
  }
  $("chart-sweep").hidden = false;
  plot("chart-sweep", response.figure);
}

async function reportAuto() {
  if (!autoMode || autoDone || !lastResult?.full) return;
  autoDone = true;
  const traces = (id) => document.querySelectorAll(`#${id} .scatterlayer .trace`).length;
  const exported = await window.pywebview.api.export(current, basis, null, {});
  window.pywebview.api.finish({
    export_ok: exported.ok,
    export_folder: exported.folder ?? exported.problems,
    housing_options: lastResult.housing?.options.length ?? 0,
    platform_routes: lastResult.platforms?.rows.length ?? 0,
    hero: $("hero-number").textContent,
    hero_range: $("hero-range").textContent,
    goal_success: $("goal-value").textContent,
    net_worth_traces: traces("chart-net-worth"),
    income_traces: traces("chart-income"),
    table_rows: $("table-body").children.length,
    paths: lastResult.paths,
    strategies: lastResult.strategies.length,
    robustness: lastResult.robustness?.length ?? 0,
    refine_ms: Math.round(performance.now() - refineStarted),
    total_ms: Math.round(performance.now()),
  });
}

async function loadFromFiles() {
  const state = await window.pywebview.api.get_state();
  $("data-dir").textContent = state.data_dir;
  autoMode = state.auto;
  signature = state.signature;
  if (state.raw) {
    loaded = clone(state.raw);
    current = clone(state.raw);
    fillForm();
    renderEditor();
    renderHousingEditor();
    renderCycleSettings();
    updateActions();
  }
  if (state.problems.length) {
    showBanner("critical", state.problems);
    return;
  }
  clearBanner();
  await runCalculate();
}

async function pollFiles() {
  const latest = await window.pywebview.api.poll();
  if (JSON.stringify(latest) === JSON.stringify(signature)) return;
  if (current !== null && isDirty()) {
    signature = latest;
    showBanner("warning", ["Your files changed outside the app, and the panel has unsaved changes."], [
      ["Use the files", loadFromFiles],
      ["Keep my changes", clearBanner],
    ]);
  } else {
    await loadFromFiles();
  }
}

function setBasis(next) {
  basis = next;
  for (const name of ["nominal", "real"]) {
    const button = $(`basis-${name}`);
    button.classList.toggle("active", name === next);
    button.setAttribute("aria-pressed", String(name === next));
  }
  if (current) runCalculate();
}

function setTab(name) {
  activeTab = name;
  document.body.classList.remove("inputs-open");
  for (const tab of document.querySelectorAll(".tab")) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
    $(`tab-${tab.dataset.tab}`).hidden = !active;
  }
  render();
}

function start() {
  for (const input of fields()) {
    input.addEventListener(input.tagName === "SELECT" ? "change" : "input", () => {
      if (!current) return;
      setPath(current, input.dataset.path, readField(input));
      changed();
    });
  }
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => setTab(tab.dataset.tab));
  }
  $("form").addEventListener("submit", (event) => event.preventDefault());
  $("save").addEventListener("click", async () => {
    const response = await window.pywebview.api.save(current);
    if (!response.ok) {
      showBanner("critical", response.problems);
      return;
    }
    signature = response.signature;
    loaded = clone(current);
    updateActions();
    clearBanner();
  });
  $("revert").addEventListener("click", async () => {
    current = clone(loaded);
    fillForm();
    renderEditor();
    renderHousingEditor();
    renderCycleSettings();
    updateActions();
    await runCalculate();
  });
  $("basis-nominal").addEventListener("click", () => setBasis("nominal"));
  $("basis-real").addEventListener("click", () => setBasis("real"));
  $("fan-a").addEventListener("change", () => renderFans(lastResult));
  $("fan-b").addEventListener("change", () => renderFans(lastResult));
  $("sweep-run").addEventListener("click", runSweep);
  $("export").addEventListener("click", runExport);
  $("backup").addEventListener("click", runBackup);
  $("restore").addEventListener("click", () => $("restore-file").click());
  $("restore-file").addEventListener("change", (e) => runRestore(e.target.files[0]));
  $("inputs-open").addEventListener("click", () => document.body.classList.add("inputs-open"));
  $("inputs-close").addEventListener("click", () => document.body.classList.remove("inputs-open"));
  $("home-year-option").addEventListener("change", () => renderHomeYears(lastResult));
  $("loan-option").addEventListener("change", () => renderLoans(lastResult));
  $("home-add-buy").addEventListener("click", () => {
    const loan = loans("home")[0];
    current.housing.options.push({
      id: newOptionId("home"), name: "New home", kind: "buy", enabled: false, price: 8000000,
      listing_discount: 0.05, appraisal_shortfall: 0.05, closing_cost: 0.04, selling_cost: 0.1,
      property_tax_rate: 0.004, insurance_rate: 0.002, loan: loan.id,
      fix_years: Number(Object.keys(loan.rates)[0]), term_years: loan.max_term_years,
    });
    changed();
    renderHousingEditor();
  });
  $("home-add-rent").addEventListener("click", () => {
    current.housing.options.push({ id: newOptionId("rent"), name: "New rental", kind: "rent", enabled: false, monthly_rent: 40000 });
    changed();
    renderHousingEditor();
  });
  $("sweep-metric").addEventListener("change", () => {
    if (!$("chart-sweep").hidden) runSweep();
  });
  $("strategy-add").addEventListener("click", () => {
    const first = vehicleChoices()[0];
    current.strategies.strategies.push({
      id: uniqueId("strategy"), name: "New strategy", enabled: false, weights: { [first.id]: 1 },
    });
    changed();
    renderEditor();
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (current) runCalculate();
  });
  loadFromFiles();
  setInterval(pollFiles, POLL_MS);
}

window.addEventListener("pywebviewready", start);

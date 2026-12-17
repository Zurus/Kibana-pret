/* Popup Kibana Log Beautifier (Уровень 2: одна главная кнопка) */

const KIBANA_HOSTS = {
    test: 'kibana.rshbdev.ru',
    prod: 'kibana.rshb.pro'
};

const statusEl = document.getElementById('status');
const mainBtn = document.getElementById('mainBtn');
const copyRow = document.getElementById('copyRow');
const copyBtn = document.getElementById('copyBtn');
const autoCaptureEl = document.getElementById('autoCapture');
const openBtn = document.getElementById('openBtn');
const clearBtn = document.getElementById('clearBtn');
const bufCountEl = document.getElementById('bufCount');
const envTestEl = document.getElementById('envTest');
const envProdEl = document.getElementById('envProd');

let pollTimer = 0;
let activeTabId = null;

async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
}

function isKibana(tab) {
    return tab && tab.url && Object.values(KIBANA_HOSTS).some(h => tab.url.includes(h));
}

function currentEnv(tab) {
    if (!tab || !tab.url) return null;
    if (tab.url.includes(KIBANA_HOSTS.prod)) return 'prod';
    if (tab.url.includes(KIBANA_HOSTS.test)) return 'test';
    return null;
}

function refreshEnv(tab) {
    const env = currentEnv(tab);
    envTestEl.classList.toggle('active', env === 'test');
    envProdEl.classList.toggle('active', env === 'prod');
}

async function callInMain(tabId, fnName, ...args) {
    try {
        const [res] = await chrome.scripting.executeScript({
            target: { tabId, allFrames: false },
            world: 'MAIN',
            func: (name, ...a) => {
                if (!window.__kbv) return null;
                const f = window.__kbv[name];
                return typeof f === 'function' ? f(...a) : null;
            },
            args: [fnName, ...args]
        });
        return res ? res.result : null;
    } catch (err) {
        console.warn('[KBV popup] executeScript error:', err);
        return null;
    }
}

function setStatus(html, warn = false) {
    statusEl.classList.toggle('warn', warn);
    statusEl.innerHTML = html;
}

function setMain(label, disabled, danger) {
    mainBtn.textContent = label;
    mainBtn.disabled = !!disabled;
    mainBtn.classList.toggle('danger', !!danger);
}

function pluralLogs(n) {
    const n10 = n % 10, n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return 'запись';
    if (n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20)) return 'записи';
    return 'записей';
}

function fmt(n) {
    return String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function renderExportStatus(s) {
    copyRow.style.display = (s && s.hasResult) ? 'flex' : 'none';

    if (!s || !s.hasRequest) {
        setStatus('<span class="lbl">Сначала выполните любой поиск в Discover.</span>');
        setMain('⬇ Выгрузить текущий запрос', true);
        return;
    }

    if (s.running) {
        setStatus(
            `<span class="num">${fmt(s.done)}</span> ` +
            `<span class="lbl">/ ${s.total ? fmt(s.total) : '…'} строк</span><br>` +
            `<span class="lbl">Выгрузка выполняется…</span>`
        );
        setMain('✕ Отменить выгрузку', false, true);
        return;
    }

    if (s.error && !s.hasResult) {
        setStatus(
            `<span class="lbl">${s.error}</span>` +
            (s.limited ? '<br><span class="lbl">Достигнут лимит 50 000 строк.</span>' : '')
        , true);
        setMain('⚠ Повторить выгрузку', false);
        return;
    }

    if (s.hasResult) {
        setStatus(
            `<span class="num">${fmt(s.done)}</span> ` +
            `<span class="lbl">строк готово к скачиванию</span>` +
            (s.limited ? '<br><span class="lbl">Лимит 50 000 строк достигнут.</span>' : '')
        );
        setMain(`⬇ Скачать файл (${fmt(s.done)} строк)`, false);
        return;
    }

    setStatus('<span class="lbl">Готово к выгрузке. Клик — собрать файл.</span>');
    setMain('⬇ Выгрузить текущий запрос', false);
}

function stopPolling() {
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = 0;
    }
}

function startPolling(tabId) {
    stopPolling();
    pollTimer = setInterval(async () => {
        const s = await callInMain(tabId, 'exportStatus');
        renderExportStatus(s);
        if (!s || !s.running) stopPolling();
    }, 500);
}

async function refreshBufCount(tab) {
    const count = await callInMain(tab.id, 'getCount');
    if (count === null) {
        bufCountEl.textContent = 'Плагин не загрузился — обновите страницу (F5).';
        return false;
    }
    bufCountEl.textContent = 'В буфере: ' + count + ' ' + pluralLogs(count) + '.';
    return true;
}

(async function init() {
    const tab = await getActiveTab();

    if (!isKibana(tab)) {
        refreshEnv(tab);
        setStatus('<span class="lbl">Откройте вкладку Kibana, чтобы плагин работал.</span>', true);
        setMain('⬇ Выгрузить текущий запрос', true);
        bufCountEl.textContent = '';
        return;
    }

    refreshEnv(tab);
    activeTabId = tab.id;

    // Тумблер (по умолчанию выключен)
    const stored = await chrome.storage.local.get(['kbv_auto_capture']);
    const auto = stored.kbv_auto_capture === true;
    autoCaptureEl.checked = auto;
    await callInMain(tab.id, 'setAutoCapture', auto);

    if (!await refreshBufCount(tab)) {
        setStatus(
            '<span class="lbl">На этой вкладке плагин ещё не загрузился.<br>' +
            'Обновите страницу (F5) и попробуйте снова.</span>', true
        );
        setMain('⬇ Выгрузить текущий запрос', true);
        return;
    }

    // Последний запрос мог быть сделан до открытия popup
    const meta = await callInMain(tab.id, 'lastRequestMeta');
    const st = await callInMain(tab.id, 'exportStatus');
    renderExportStatus(st && st.hasRequest ? st : meta);

    if (meta && meta.hasRequest) {
        // Отладочная копия последнего запроса
        chrome.storage.local.set({ kbv_lastRequest: meta });
    }

    if (st && st.running) startPolling(tab.id);
})();

autoCaptureEl.addEventListener('change', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    const value = autoCaptureEl.checked;
    await chrome.storage.local.set({ kbv_auto_capture: value });
    await callInMain(tab.id, 'setAutoCapture', value);
});

// Переключатель окружения: если открыта вкладка нужного стенда —
// переключаемся на неё, иначе открываем Kibana нового окружения
async function switchEnv(env) {
    const all = await chrome.tabs.query({});
    const targetHost = KIBANA_HOSTS[env];
    const existing = all.find(t => t.id !== activeTabId && t.url && t.url.includes(targetHost));
    if (existing) {
        await chrome.tabs.update(existing.id, { active: true });
        if (existing.windowId) await chrome.windows.update(existing.windowId, { focused: true });
        return;
    }
    await chrome.tabs.create({ url: 'https://' + targetHost + '/app/discover' });
}

envTestEl.addEventListener('click', async () => { await switchEnv('test'); window.close(); });
envProdEl.addEventListener('click', async () => { await switchEnv('prod'); window.close(); });

mainBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    const s = await callInMain(tab.id, 'exportStatus');

    if (s && s.running) {
        await callInMain(tab.id, 'cancelExport');
    } else if (s && s.hasResult) {
        await callInMain(tab.id, 'downloadExport');
    } else {
        const r = await callInMain(tab.id, 'startExport');
        if (r && r.running) startPolling(tab.id);
    }

    // Состояние могло смениться (быстрый путь / отмена) — перечитываем
    setTimeout(async () => {
        const s2 = await callInMain(tab.id, 'exportStatus');
        renderExportStatus(s2);
        if (s2 && s2.running) startPolling(tab.id);
    }, 150);
});

copyBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    const ok = await callInMain(tab.id, 'copyExport');
    if (ok) {
        copyBtn.textContent = '✓ Скопировано';
        setTimeout(() => copyBtn.textContent = '📋 Копировать в буфер обмена', 1200);
    }
});

openBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;
    await callInMain(tab.id, 'open');
    window.close();
});

clearBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    await callInMain(tab.id, 'clear');
    await refreshBufCount(tab);
});

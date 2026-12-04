/* Popup Kibana Log Beautifier */

const KIBANA_HOST = 'kibana.rshbdev.ru';

const statusEl = document.getElementById('status');
const openBtn  = document.getElementById('openBtn');
const clearBtn = document.getElementById('clearBtn');

const exportStatusEl = document.getElementById('exportStatus');
const exportBtn = document.getElementById('exportBtn');
const cancelExportBtn = document.getElementById('cancelExportBtn');
const downloadExportBtn = document.getElementById('downloadExportBtn');
const copyExportBtn = document.getElementById('copyExportBtn');
const autoCaptureEl = document.getElementById('autoCapture');

let pollTimer = 0;

async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
}

function isKibana(tab) {
    return tab && tab.url && tab.url.includes(KIBANA_HOST);
}

async function callInMain(tabId, fnName, ...args) {
    try {
        const [res] = await chrome.scripting.executeScript({
            target: { tabId, allFrames: false },
            world:  'MAIN',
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

function setExportStatus(html, warn = false) {
    exportStatusEl.classList.toggle('warn', warn);
    exportStatusEl.innerHTML = html;
}

function setEnabled(on) {
    openBtn.disabled  = !on;
    clearBtn.disabled = !on;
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
    if (!s || !s.hasRequest) {
        setExportStatus('<span class="lbl">Сначала выполните любой поиск в Discover.</span>');
        exportBtn.disabled = true;
        cancelExportBtn.disabled = true;
        downloadExportBtn.disabled = true;
        copyExportBtn.disabled = true;
        return;
    }

    if (s.running) {
        setExportStatus(
            `<span class="num">${fmt(s.done)}</span> ` +
            `<span class="lbl">/ ${s.total ? fmt(s.total) : '…'} строк</span><br>` +
            `<span class="lbl">Выгрузка выполняется…</span>`
        );
        exportBtn.disabled = true;
        cancelExportBtn.disabled = false;
        downloadExportBtn.disabled = true;
        copyExportBtn.disabled = true;
        return;
    }

    if (s.error) {
        setExportStatus(
            `<span class="lbl">${s.error}</span>` +
            (s.limited ? '<br><span class="lbl">Достигнут лимит 50 000 строк.</span>' : '')
        , true);
        exportBtn.disabled = false;
        cancelExportBtn.disabled = true;
        downloadExportBtn.disabled = !!s.hasResult;
        copyExportBtn.disabled = !s.hasResult;
        return;
    }

    setExportStatus(
        `<span class="num">${fmt(s.done)}</span> ` +
        `<span class="lbl">строк готово к выгрузке</span>` +
        (s.limited ? '<br><span class="lbl">Лимит 50 000 строк достигнут.</span>' : '')
    );

    exportBtn.disabled = false;
    cancelExportBtn.disabled = true;
    downloadExportBtn.disabled = !s.hasResult;
    copyExportBtn.disabled = !s.hasResult;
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

async function refreshBaseStatus(tab) {
    const count = await callInMain(tab.id, 'getCount');

    if (count === null) {
        setStatus(
            '<span class="lbl">На этой вкладке плагин ещё не загрузился.<br>' +
            'Обновите страницу (F5) и попробуйте снова.</span>', true
        );
        setEnabled(false);
        return false;
    }

    setStatus(
        `<span class="num">${count}</span> ` +
        `<span class="lbl">${pluralLogs(count)} поймано</span><br>` +
        `<span class="lbl">Сделайте запрос в Kibana — счётчик обновится.</span>`
    );
    setEnabled(true);
    return true;
}

(async function init() {
    const tab = await getActiveTab();

    if (!isKibana(tab)) {
        setStatus('<span class="lbl">Откройте вкладку Kibana, чтобы плагин работал.</span>', true);
        setEnabled(false);
        renderExportStatus(null);
        return;
    }

    // Восстановить тумблер
    const stored = await chrome.storage.local.get(['kbv_auto_capture']);
    const auto = stored.kbv_auto_capture !== false;
    autoCaptureEl.checked = auto;
    await callInMain(tab.id, 'setAutoCapture', auto);

    const ok = await refreshBaseStatus(tab);
    if (!ok) return;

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
    await refreshBaseStatus(tab);
});

exportBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    const s = await callInMain(tab.id, 'startExport');
    renderExportStatus(s);

    if (s && s.running) startPolling(tab.id);
});

cancelExportBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    await callInMain(tab.id, 'cancelExport');

    // Дать AbortController завершить текущий fetch
    setTimeout(async () => {
        const s = await callInMain(tab.id, 'exportStatus');
        renderExportStatus(s);
        if (s && s.running) startPolling(tab.id);
    }, 100);
});

downloadExportBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;
    await callInMain(tab.id, 'downloadExport');
});

copyExportBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!isKibana(tab)) return;

    const ok = await callInMain(tab.id, 'copyExport');
    if (ok) {
        copyExportBtn.textContent = '✓ Скопировано';
        setTimeout(() => copyExportBtn.textContent = '📋 Копировать', 1200);
    }
});
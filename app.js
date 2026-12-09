// ============================================================================
// CONFIGURACIÓN GENERAL DEL CONTRATO Y RED POLYGON AMOY
// ============================================================================

// Dirección desplegada del contrato Escrow en Polygon Amoy Testnet
const ESCROW_CONTRACT_ADDRESS = "0xA3266d32A130cd803abC22dDbbE16f10F8a852D8";

// Identificadores de red para Polygon Amoy (80002 decimal = 0x13882 hexadecimal)
const AMOY_CHAIN_ID = 80002;
const AMOY_CHAIN_ID_HEX = "0x13882";

// Clave en localStorage para conservar el historial de órdenes entre recargas
const HISTORY_STORAGE_KEY = "p2p_escrow_history_amoy";

// Tiempo máximo de espera en UI antes de liberar el bloqueo visual (45 segundos)
const TX_CONFIRMATION_TIMEOUT_MS = 45000;

// ABI legible alineado con el contrato desplegado en 0xA3266d32A130cd803abC22dDbbE16f10F8a852D8
const ESCROW_ABI = [
    "function admin() view returns (address)",
    "function contadorOfertas() view returns (uint256)",
    "function feePercent() view returns (uint256)",
    "function listaNegra(address) view returns (bool)",
    "function ofertas(uint256) view returns (uint256 id, address vendedor, address comprador, uint256 montoDeposito, uint256 montoCrypto, uint256 tasa, bool activa, bool completada, bool enDisputa)",
    "function crearOferta(uint256 _montoCrypto, uint256 _tasa) payable",
    "function tomarOferta(uint256 _id) payable",
    "function liberarFondos(uint256 _id)",
    "function abrirDisputa(uint256 _id)",
    "function resolverDisputa(uint256 _id, bool _favorComprador)"
];

// ============================================================================
// ESTADO DE SESIÓN, BLOCKCHAIN Y UI
// ============================================================================

let provider = null;
let signer = null;
let contract = null;
let currentAccount = null;
let activeOffers = [];
let currentOrderContext = null;
let orderHistory = loadHistoryFromStorage();
let orderTimerInterval = null;
let remainingSeconds = 120;
let isRefreshingOffers = false;

// Referencias a elementos del DOM según los IDs reales de index.html
const btnConnect = document.getElementById("btn-connect");
const pwaBadge = document.getElementById("pwa-badge");
const btnNewOrder = document.getElementById("btn-new-order");
const modalOrder = document.getElementById("modal-order");
const btnCancelModal = document.getElementById("btn-cancel-modal");
const formOrder = document.getElementById("form-order");
const offersContainer = document.getElementById("offers-container");
const historyContainer = document.getElementById("history-container");
const tradeTabsSection = document.querySelector(".trade-tabs");
const filtersSection = document.querySelector(".filters");
const historySection = document.querySelector(".history-section");
const orderView = document.getElementById("order-view");
const btnBack = document.getElementById("btn-back");

// ============================================================================
// UTILIDADES DE NOTIFICACIÓN, PERSISTENCIA Y FORMATO
// ============================================================================

function showToast(message, type = "info") {
    let container = document.getElementById("toast-container");
    if (!container) {
        container = document.createElement("div");
        container.id = "toast-container";
        container.style.cssText = "position:fixed;top:16px;right:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;max-width:340px;";
        document.body.appendChild(container);
    }

    const toast = document.createElement("div");
    const bgMap = {
        info: "#1f6feb",
        success: "#198754",
        warning: "#b45309",
        error: "#dc3545"
    };
    toast.style.cssText = `background:${bgMap[type] || bgMap.info};color:#fff;padding:10px 14px;border-radius:8px;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.35);`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => toast.remove(), 4800);
}

function loadHistoryFromStorage() {
    try {
        const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
        console.warn("No se pudo leer el historial desde localStorage:", err);
        return [];
    }
}

function saveHistoryToStorage() {
    try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(orderHistory));
    } catch (err) {
        console.warn("No se pudo guardar el historial en localStorage:", err);
    }
}

function formatShortAddress(addr) {
    if (!addr || addr === ethers.constants.AddressZero) return "Sin asignar";
    return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

// ============================================================================
// CÁLCULO DINÁMICO DE GAS, NONCE Y ESPERA NO BLOQUEANTE EN POLYGON AMOY
// ============================================================================

async function buildAmoyTxOptions(valueWei = null) {
    const options = {};
    if (valueWei) {
        options.value = valueWei;
    }

    try {
        const signerAddress = currentAccount || (await signer.getAddress());
        const [feeData, latestNonce, pendingNonce] = await Promise.all([
            provider.getFeeData(),
            provider.getTransactionCount(signerAddress, "latest"),
            provider.getTransactionCount(signerAddress, "pending")
        ]);

        // Si el nodo tiene una tx previa rezagada en mempool, elevamos el piso de gas para reemplazarla sin underpriced
        const hasPendingInNode = pendingNonce > latestNonce;
        const minPriority = ethers.utils.parseUnits(hasPendingInNode ? "50" : "35", "gwei");
        const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas && feeData.maxPriorityFeePerGas.gt(minPriority)
            ? feeData.maxPriorityFeePerGas.mul(hasPendingInNode ? 130 : 110).div(100)
            : minPriority;

        if (hasPendingInNode) {
            options.nonce = latestNonce;
        }

        if (feeData.maxFeePerGas) {
            const multiplier = hasPendingInNode ? 160 : 135;
            const bufferedMaxFee = feeData.maxFeePerGas.mul(multiplier).div(100);
            options.maxPriorityFeePerGas = maxPriorityFeePerGas;
            options.maxFeePerGas = bufferedMaxFee.gt(maxPriorityFeePerGas)
                ? bufferedMaxFee
                : maxPriorityFeePerGas.add(ethers.utils.parseUnits("20", "gwei"));
        } else {
            options.maxPriorityFeePerGas = maxPriorityFeePerGas;
            options.maxFeePerGas = maxPriorityFeePerGas.add(ethers.utils.parseUnits("20", "gwei"));
        }
    } catch (err) {
        console.warn("No se pudo consultar getFeeData/nonce, delegando estimación a MetaMask:", err);
    }

    return options;
}

async function waitForTxWithTimeout(tx, timeoutMs = TX_CONFIRMATION_TIMEOUT_MS) {
    let timeoutId = null;

    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            const timeoutErr = new Error("TX_CONFIRMATION_TIMEOUT");
            timeoutErr.code = "TX_CONFIRMATION_TIMEOUT";
            timeoutErr.txHash = tx.hash;
            reject(timeoutErr);
        }, timeoutMs);
    });

    try {
        const receipt = await Promise.race([tx.wait(1), timeoutPromise]);
        clearTimeout(timeoutId);
        return receipt;
    } catch (err) {
        clearTimeout(timeoutId);

        // Si el usuario aceleró la transacción en MetaMask y se minó el reemplazo
        if (err.code === "TRANSACTION_REPLACED" && !err.cancelled && err.receipt) {
            return err.receipt;
        }
        throw err;
    }
}

function handleBlockchainError(err, defaultMessage) {
    console.error(defaultMessage, err);

    if (err.code === "TX_CONFIRMATION_TIMEOUT") {
        showToast(
            `La red Amoy está lenta. Tx enviada (${err.txHash.slice(0, 10)}...), puedes seguir operando y refrescar en unos segundos.`,
            "warning"
        );
        return;
    }

    if (err.code === 4001 || err.code === "ACTION_REJECTED") {
        showToast("Transacción cancelada por el usuario en MetaMask.", "warning");
        return;
    }

    if (err.code === "TRANSACTION_REPLACED" && err.cancelled) {
        showToast("La transacción fue cancelada desde MetaMask.", "warning");
        return;
    }

    const reason = err?.reason || err?.data?.message || err?.message || defaultMessage;
    showToast(`Error en blockchain: ${reason}`, "error");
}

// ============================================================================
// TEMPORIZADOR Y CONTROL DE BOTONES EN LA VISTA DE ORDEN
// ============================================================================

function stopOrderTimer() {
    if (orderTimerInterval) {
        clearInterval(orderTimerInterval);
        orderTimerInterval = null;
    }
}

function setTimerDisplayText(text) {
    const timerDisplay = document.getElementById("timer-display");
    if (timerDisplay) {
        timerDisplay.textContent = text;
    }
}

function startOrderTimer(seconds = 120) {
    stopOrderTimer();
    remainingSeconds = seconds;

    const renderTime = () => {
        const mins = String(Math.floor(remainingSeconds / 60)).padStart(2, "0");
        const secs = String(remainingSeconds % 60).padStart(2, "0");
        setTimerDisplayText(`${mins}:${secs}`);
    };

    renderTime();
    orderTimerInterval = setInterval(() => {
        if (remainingSeconds > 0) {
            remainingSeconds -= 1;
            renderTime();
        } else {
            stopOrderTimer();
            setTimerDisplayText("00:00");
            const statusText = document.getElementById("order-status-text");
            if (statusText && currentOrderContext && !currentOrderContext.completada && !currentOrderContext.enDisputa) {
                statusText.textContent = "Tiempo de ventana agotado — verifica estado o abre disputa si aplica.";
            }
        }
    }, 1000);
}

function setOrderButtonsLocked(locked, isCompleted = false) {
    const btnMarkPaid = document.getElementById("btn-mark-paid");
    const btnRelease = document.getElementById("btn-release-funds");
    const btnDispute = document.getElementById("btn-dispute");
    const buttons = [btnMarkPaid, btnRelease, btnDispute];

    buttons.forEach((btn) => {
        if (!btn) return;
        btn.disabled = Boolean(locked);
        btn.style.opacity = locked ? "0.5" : "1";
        btn.style.cursor = locked ? "not-allowed" : "pointer";
        if (locked && isCompleted) {
            btn.classList.add("hidden");
        }
    });
}

function aplicarVisibilidadPorRol(datosOferta) {
    const btnMarkPaid = document.getElementById("btn-mark-paid");
    const btnRelease = document.getElementById("btn-release-funds");
    const btnDispute = document.getElementById("btn-dispute");

    if (!btnMarkPaid || !btnRelease || !btnDispute) return;

    btnMarkPaid.classList.remove("hidden");
    btnRelease.classList.remove("hidden");
    btnDispute.classList.remove("hidden");

    const acct = (currentAccount || "").toLowerCase();
    const seller = (datosOferta?.seller || "").toLowerCase();
    const buyer = (datosOferta?.buyer || "").toLowerCase();

    if (acct && seller && acct === seller && acct !== buyer) {
        btnMarkPaid.classList.add("hidden");
    } else if (acct && buyer && acct === buyer && acct !== seller) {
        btnRelease.classList.add("hidden");
    }
}

// ============================================================================
// HISTORIAL EN MEMORIA + LOCALSTORAGE
// ============================================================================

function upsertHistoryEntry(entry) {
    const idx = orderHistory.findIndex((item) => String(item.offerId) === String(entry.offerId));
    if (idx >= 0) {
        orderHistory[idx] = { ...orderHistory[idx], ...entry };
    } else {
        orderHistory.unshift(entry);
    }
    saveHistoryToStorage();
    renderHistory();
}

function renderHistory() {
    if (!historyContainer) return;
    if (!orderHistory.length) {
        historyContainer.innerHTML = `<p style="color:#8b949e;font-size:0.9rem;">No hay transacciones registradas en esta sesión.</p>`;
        return;
    }

    historyContainer.innerHTML = orderHistory.map((item) => `
        <div style="background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;">
            <div>
                <strong>Oferta #${item.offerId}</strong> · ${item.montoCrypto} USDT @ ${item.tasa} Bs (${item.montoFiat} Bs)
                <div style="font-size:12px;color:#8b949e;">${item.fecha || ""}</div>
            </div>
            <span style="padding:4px 10px;border-radius:6px;font-size:12px;font-weight:600;background:#21262d;color:#fff;">
                ${item.estado}
            </span>
        </div>
    `).join("");
}

// ============================================================================
// CONEXIÓN CON METAMASK Y LECTURA DEL CONTRATO EN AMOY
// ============================================================================

function resolveOfferState(raw) {
    const activa = Boolean(raw.activa);
    const completada = Boolean(raw.completada);
    const enDisputa = Boolean(raw.enDisputa);

    if (enDisputa) {
        return { label: "En Disputa", enDisputa: true, completada: false, activa };
    }
    if (completada) {
        return { label: "Completada", enDisputa: false, completada: true, activa: false };
    }
    if (!activa) {
        return { label: "Inactiva", enDisputa: false, completada: false, activa: false };
    }
    return { label: "Activa", enDisputa: false, completada: false, activa: true };
}

function syncWalletUI(account) {
    currentAccount = account || null;
    if (btnConnect) {
        btnConnect.textContent = currentAccount ? formatShortAddress(currentAccount) : "Conectar Wallet";
    }
    if (pwaBadge && currentAccount) {
        pwaBadge.textContent = "Amoy";
    }
    if (currentOrderContext && orderView && !orderView.classList.contains("hidden")) {
        aplicarVisibilidadPorRol(currentOrderContext);
    }
}

async function ensureAmoyNetwork() {
    if (!window.ethereum) {
        throw new Error("MetaMask no detectado");
    }

    const chainIdHex = await window.ethereum.request({ method: "eth_chainId" });
    if (parseInt(chainIdHex, 16) !== AMOY_CHAIN_ID) {
        try {
            await window.ethereum.request({
                method: "wallet_switchEthereumChain",
                params: [{ chainId: AMOY_CHAIN_ID_HEX }]
            });
        } catch (switchError) {
            if (switchError.code === 4902) {
                await window.ethereum.request({
                    method: "wallet_addEthereumChain",
                    params: [{
                        chainId: AMOY_CHAIN_ID_HEX,
                        chainName: "Polygon Amoy Testnet",
                        nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
                        rpcUrls: ["https://rpc-amoy.polygon.technology/"],
                        blockExplorerUrls: ["https://amoy.polygonscan.com/"]
                    }]
                });
            } else {
                throw switchError;
            }
        }
    }

    provider = new ethers.providers.Web3Provider(window.ethereum);
    signer = provider.getSigner();
    contract = new ethers.Contract(ESCROW_CONTRACT_ADDRESS, ESCROW_ABI, signer);
}

async function conectarWallet(silent = false) {
    if (!window.ethereum) {
        if (!silent) showToast("Instala o habilita MetaMask para operar en Polygon Amoy.", "warning");
        return;
    }

    try {
        const method = silent ? "eth_accounts" : "eth_requestAccounts";
        const accounts = await window.ethereum.request({ method });
        if (accounts && accounts.length > 0) {
            syncWalletUI(accounts[0]);
            await ensureAmoyNetwork();
            await cargarOfertasBlockchain();
        } else {
            syncWalletUI(null);
            if (!silent) showToast("No se seleccionó ninguna cuenta en MetaMask.", "warning");
        }
    } catch (err) {
        console.error("Error al conectar wallet:", err);
        if (!silent) showToast("No se pudo conectar la wallet o cambiar a Amoy.", "error");
    }
}

async function cargarOfertasBlockchain() {
    if (isRefreshingOffers) return;
    isRefreshingOffers = true;

    try {
        if (!window.ethereum) return;
        const chainIdHex = await window.ethereum.request({ method: "eth_chainId" });
        if (parseInt(chainIdHex, 16) !== AMOY_CHAIN_ID) return;

        const readProvider = provider || new ethers.providers.Web3Provider(window.ethereum);
        const readContract = new ethers.Contract(ESCROW_CONTRACT_ADDRESS, ESCROW_ABI, readProvider);
        const countBN = await readContract.contadorOfertas();
        const total = countBN.toNumber();
        const loaded = [];

        for (let i = 1; i <= total; i++) {
            const raw = await readContract.ofertas(i);
            const stateInfo = resolveOfferState(raw);
            const montoCrypto = Number(raw.montoCrypto.toString());
            const tasa = Number(raw.tasa.toString());
            const montoDepositoPol = ethers.utils.formatEther(raw.montoDeposito);

            loaded.push({
                offerId: raw.id.toString(),
                seller: raw.vendedor,
                buyer: raw.comprador,
                montoDepositoPol,
                montoCrypto,
                tasa,
                montoFiat: (montoCrypto * tasa).toFixed(2),
                activa: stateInfo.activa,
                estadoLabel: stateInfo.label,
                enDisputa: stateInfo.enDisputa,
                completada: stateInfo.completada
            });
        }

        activeOffers = loaded;
        renderOffers();
    } catch (err) {
        console.warn("No se pudieron cargar ofertas desde Amoy:", err.message || err);
    } finally {
        isRefreshingOffers = false;
    }
}

function renderOffers() {
    if (!offersContainer) return;
    const visibleOffers = activeOffers.filter((o) => !o.completada && (o.activa || o.enDisputa));

    if (!visibleOffers.length) {
        offersContainer.innerHTML = `<p style="color:#8b949e;text-align:center;padding:16px;">No hay ofertas activas en el contrato en este momento. Publica una usando el botón superior.</p>`;
        return;
    }

    offersContainer.innerHTML = visibleOffers.map((offer, idx) => `
        <div style="background:#161b22;border:1px solid #30363d;border-radius:10px;padding:16px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;">
            <div>
                <div style="font-size:13px;color:#8b949e;margin-bottom:4px;">
                    ${formatShortAddress(offer.seller)} · <span style="color:${offer.enDisputa ? "#f87171" : "#34d399"};">${offer.estadoLabel}</span>
                </div>
                <div style="font-size:20px;font-weight:700;">${offer.tasa} Bs <span style="font-size:13px;font-weight:400;color:#8b949e;">/ USDT</span></div>
                <div style="font-size:13px;color:#8b949e;">Disponible: ${offer.montoCrypto} USDT · Oferta #${offer.offerId}</div>
            </div>
            <button onclick="abrirOrdenDesdeLista(${idx})" style="background:#10b981;color:#fff;border:none;padding:10px 16px;border-radius:8px;font-weight:600;cursor:pointer;">
                Intercambiar
            </button>
        </div>
    `).join("");
}

window.abrirOrdenDesdeLista = function (index) {
    const visibleOffers = activeOffers.filter((o) => !o.completada && (o.activa || o.enDisputa));
    const offer = visibleOffers[index];
    if (!offer) return;
    abrirOrdenActiva(offer);
};

// ============================================================================
// NAVEGACIÓN ENTRE MERCADO Y ORDEN ACTIVA
// ============================================================================

function abrirOrdenActiva(datosOferta) {
    currentOrderContext = { ...datosOferta };

    if (tradeTabsSection) tradeTabsSection.classList.add("hidden");
    if (filtersSection) filtersSection.classList.add("hidden");
    if (offersContainer) offersContainer.classList.add("hidden");
    if (historySection) historySection.classList.add("hidden");
    if (orderView) orderView.classList.remove("hidden");

    const statusText = document.getElementById("order-status-text");
    const statusBanner = document.querySelector(".order-status-banner");
    const btnMarkPaid = document.getElementById("btn-mark-paid");
    const btnRelease = document.getElementById("btn-release-funds");

    const estaEnDisputa = Boolean(datosOferta?.enDisputa);
    const estaCompletada = Boolean(datosOferta?.completada);

    if (btnMarkPaid) btnMarkPaid.textContent = "Tomar Oferta / Notificar Pago";
    if (btnRelease) btnRelease.textContent = "Liberar Fondos";

    aplicarVisibilidadPorRol(datosOferta);

    if (estaCompletada) {
        stopOrderTimer();
        setTimerDisplayText("--:--");
        if (statusText) statusText.textContent = "¡Orden completada! Fondos liberados.";
        if (statusBanner) { statusBanner.style.backgroundColor = "#10b981"; statusBanner.style.color = "#fff"; }
        setOrderButtonsLocked(true, true);
    } else if (estaEnDisputa) {
        stopOrderTimer();
        setTimerDisplayText("--:--");
        if (statusText) statusText.textContent = "⚠️ Orden en Disputa Arbitral (Congelada)";
        if (statusBanner) { statusBanner.style.backgroundColor = "#dc3545"; statusBanner.style.color = "#fff"; }
        setOrderButtonsLocked(true, false);
    } else {
        if (statusText) statusText.textContent = "Orden activa en Amoy — verifica o libera fondos según tu rol.";
        if (statusBanner) { statusBanner.style.backgroundColor = "#2563eb"; statusBanner.style.color = "#fff"; }
        setOrderButtonsLocked(false, false);
        startOrderTimer(120);
    }

    if (datosOferta) {
        const fiatEl = document.getElementById("order-fiat-amount");
        const cryptoEl = document.getElementById("order-crypto-amount");
        const rateEl = document.getElementById("order-rate");
        if (fiatEl) fiatEl.textContent = `${datosOferta.montoFiat} Bs`;
        if (cryptoEl) cryptoEl.textContent = `${datosOferta.montoCrypto} USDT`;
        if (rateEl) rateEl.textContent = `${datosOferta.tasa} Bs / USDT`;
    }

    const chatMsgs = document.getElementById("chat-messages");
    if (chatMsgs) {
        chatMsgs.innerHTML = `<div style="color:#8b949e;text-align:center;font-style:italic;">Canal cifrado extremo a extremo establecido. Intercambien datos de Pago Móvil de forma segura.</div>`;
    }
}

function volverAlMercado() {
    stopOrderTimer();
    currentOrderContext = null;
    if (orderView) orderView.classList.add("hidden");
    if (tradeTabsSection) tradeTabsSection.classList.remove("hidden");
    if (filtersSection) filtersSection.classList.remove("hidden");
    if (offersContainer) offersContainer.classList.remove("hidden");
    if (historySection) historySection.classList.remove("hidden");
    cargarOfertasBlockchain();
}

// ============================================================================
// ACCIONES SOBRE EL SMART CONTRACT (CREAR, TOMAR, LIBERAR, DISPUTAR)
// ============================================================================

async function publicarOferta(event) {
    if (event) event.preventDefault();

    const amountInput = document.getElementById("modal-order-amount");
    const rateInput = document.getElementById("modal-order-rate");
    const amountUSDT = parseInt(amountInput?.value || "0", 10);
    const rateBs = parseInt(rateInput?.value || "0", 10);

    if (!amountUSDT || amountUSDT <= 0 || !rateBs || rateBs <= 0) {
        showToast("Ingresa montos y tasa enteros mayores que cero.", "warning");
        return;
    }

    const submitBtn = formOrder?.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    try {
        await ensureAmoyNetwork();
        showToast("Confirma la creación de la oferta en tu wallet...", "info");

        const txOptions = await buildAmoyTxOptions(ethers.utils.parseEther("0.001"));
        const tx = await contract.crearOferta(amountUSDT, rateBs, txOptions);

        showToast("Transacción enviada. Esperando confirmación en Amoy...", "info");
        await waitForTxWithTimeout(tx);

        showToast("Oferta publicada correctamente.", "success");
        if (modalOrder) modalOrder.classList.add("hidden");
        if (formOrder) formOrder.reset();
        await cargarOfertasBlockchain();
    } catch (err) {
        if (err.code === "TX_CONFIRMATION_TIMEOUT" && modalOrder) {
            modalOrder.classList.add("hidden");
        }
        handleBlockchainError(err, "No se pudo publicar la oferta en Amoy.");
    } finally {
        if (submitBtn) submitBtn.disabled = false;
    }
}

async function marcarComoPagado() {
    if (!currentOrderContext?.offerId) return;
    setOrderButtonsLocked(true, false);

    try {
        await ensureAmoyNetwork();
        const txOptions = await buildAmoyTxOptions(ethers.utils.parseEther("0.001"));
        const tx = await contract.tomarOferta(currentOrderContext.offerId, txOptions);

        showToast("Enviando acción a tomarOferta en Amoy...", "info");
        await waitForTxWithTimeout(tx);

        const statusText = document.getElementById("order-status-text");
        if (statusText) statusText.textContent = "Oferta tomada en blockchain. Coordina el pago y liberación.";
        showToast("Acción confirmada en Amoy.", "success");
        await cargarOfertasBlockchain();
    } catch (err) {
        handleBlockchainError(err, "No se pudo ejecutar tomarOferta en esta orden o red.");
    } finally {
        if (!currentOrderContext?.completada && !currentOrderContext?.enDisputa) {
            setOrderButtonsLocked(false, false);
        }
    }
}

async function liberarFondos() {
    if (!currentOrderContext?.offerId) return;
    setOrderButtonsLocked(true, false);

    try {
        await ensureAmoyNetwork();
        const txOptions = await buildAmoyTxOptions();
        const tx = await contract.liberarFondos(currentOrderContext.offerId, txOptions);

        showToast("Liberando fondos en Amoy...", "info");
        await waitForTxWithTimeout(tx);

        stopOrderTimer();
        setTimerDisplayText("--:--");
        currentOrderContext.completada = true;

        const statusText = document.getElementById("order-status-text");
        const statusBanner = document.querySelector(".order-status-banner");
        if (statusText) statusText.textContent = "¡Orden completada! Fondos liberados.";
        if (statusBanner) { statusBanner.style.backgroundColor = "#10b981"; statusBanner.style.color = "#fff"; }
        setOrderButtonsLocked(true, true);

        upsertHistoryEntry({
            ...currentOrderContext,
            estado: "Completada",
            fecha: new Date().toLocaleString()
        });
        showToast("Fondos liberados con éxito.", "success");
        await cargarOfertasBlockchain();
    } catch (err) {
        if (!currentOrderContext?.completada && !currentOrderContext?.enDisputa) {
            setOrderButtonsLocked(false, false);
        }
        handleBlockchainError(err, "Error al liberar fondos en blockchain.");
    }
}

async function abrirDisputaOrden() {
    if (!currentOrderContext?.offerId) return;
    setOrderButtonsLocked(true, false);

    try {
        await ensureAmoyNetwork();
        const txOptions = await buildAmoyTxOptions();
        const tx = await contract.abrirDisputa(currentOrderContext.offerId, txOptions);

        showToast("Abriendo disputa en el contrato...", "warning");
        await waitForTxWithTimeout(tx);

        stopOrderTimer();
        setTimerDisplayText("--:--");
        currentOrderContext.enDisputa = true;

        const statusText = document.getElementById("order-status-text");
        const statusBanner = document.querySelector(".order-status-banner");
        if (statusText) statusText.textContent = "⚠️ Orden en Disputa Arbitral (Congelada)";
        if (statusBanner) { statusBanner.style.backgroundColor = "#dc3545"; statusBanner.style.color = "#fff"; }
        setOrderButtonsLocked(true, false);

        upsertHistoryEntry({
            ...currentOrderContext,
            estado: "En Disputa",
            fecha: new Date().toLocaleString()
        });
        showToast("Disputa abierta y orden congelada.", "warning");
        await cargarOfertasBlockchain();
    } catch (err) {
        if (!currentOrderContext?.completada && !currentOrderContext?.enDisputa) {
            setOrderButtonsLocked(false, false);
        }
        handleBlockchainError(err, "Error al abrir disputa en blockchain.");
    }
}

// ============================================================================
// EVENTOS DE INTERFAZ, CAMBIO DE CUENTA Y VISIBILIDAD DE PESTAÑA
// ============================================================================

if (btnConnect) {
    btnConnect.addEventListener("click", () => conectarWallet(false));
}
if (btnNewOrder && modalOrder) {
    btnNewOrder.addEventListener("click", () => modalOrder.classList.remove("hidden"));
}
if (btnCancelModal && modalOrder) {
    btnCancelModal.addEventListener("click", () => modalOrder.classList.add("hidden"));
}
if (formOrder) {
    formOrder.addEventListener("submit", publicarOferta);
}
if (btnBack) {
    btnBack.addEventListener("click", volverAlMercado);
}

const tabBuy = document.getElementById("tab-buy");
const tabSell = document.getElementById("tab-sell");

if (tabBuy && tabSell) {
    tabBuy.addEventListener("click", () => {
        tabBuy.classList.add("active");
        tabSell.classList.remove("active");
        renderOffers();
    });
    tabSell.addEventListener("click", () => {
        tabSell.classList.add("active");
        tabBuy.classList.remove("active");
        renderOffers();
    });
}

const markPaidBtn = document.getElementById("btn-mark-paid");
const releaseFundsBtn = document.getElementById("btn-release-funds");
const disputeBtn = document.getElementById("btn-dispute");

if (markPaidBtn) markPaidBtn.addEventListener("click", marcarComoPagado);
if (releaseFundsBtn) releaseFundsBtn.addEventListener("click", liberarFondos);
if (disputeBtn) disputeBtn.addEventListener("click", abrirDisputaOrden);

const btnSendChat = document.getElementById("btn-send-chat");
const chatInput = document.getElementById("chat-input");
if (btnSendChat && chatInput) {
    btnSendChat.addEventListener("click", () => {
        const text = chatInput.value.trim();
        const chatMessages = document.getElementById("chat-messages");
        if (!text || !chatMessages) return;
        const msgEl = document.createElement("div");
        msgEl.style.cssText = "background:#1f2937;color:#fff;padding:6px 10px;border-radius:6px;align-self:flex-end;max-width:85%;";
        msgEl.textContent = text;
        chatMessages.appendChild(msgEl);
        chatMessages.scrollTop = chatMessages.scrollHeight;
        chatInput.value = "";
    });
}

if (window.ethereum) {
    window.ethereum.on("accountsChanged", (accounts) => {
        const nextAccount = accounts && accounts.length > 0 ? accounts[0] : null;
        syncWalletUI(nextAccount);
        if (nextAccount) {
            ensureAmoyNetwork().then(cargarOfertasBlockchain).catch(() => {});
        }
    });
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
        cargarOfertasBlockchain();
    }
});

renderHistory();
conectarWallet(true).then(() => cargarOfertasBlockchain());

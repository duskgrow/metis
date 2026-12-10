'use strict'

const api = window.metisDesktop

const elNodeList = document.getElementById('node-list')
const elHubStatus = document.getElementById('hub-status')
const elActiveDot = document.getElementById('active-dot')
const elActiveName = document.getElementById('active-name')
const elActiveDetail = document.getElementById('active-detail')
const elPlaceholderTitle = document.getElementById('placeholder-title')
const elPlaceholderDesc = document.getElementById('placeholder-desc')
const elPlaceholderError = document.getElementById('placeholder-error')

const elModal = document.getElementById('settings-modal')
const elInputHubUrl = document.getElementById('input-hub-url')
const elInputEnableLocal = document.getElementById('input-enable-local')
const elDeviceId = document.getElementById('device-id-display')
const elDevicePubKey = document.getElementById('device-pubkey-display')
const elSaveToast = document.getElementById('save-toast')

let currentSnapshot = null

function statusDotClass(status) {
  switch (status) {
    case 'online': return 'dot dot-online'
    case 'starting': return 'dot dot-starting'
    case 'degraded': return 'dot dot-degraded'
    case 'error': return 'dot dot-error'
    default: return 'dot dot-offline'
  }
}

function render(snapshot) {
  currentSnapshot = snapshot
  elNodeList.innerHTML = ''

  for (const node of snapshot.nodes) {
    const btn = document.createElement('button')
    btn.className = `node-item${node.id === snapshot.activeNodeId ? ' active' : ''}`
    btn.onclick = async () => {
      const res = await api.selectNode(node.id)
      if (!res.ok && res.error) {
        showError(res.error)
      } else {
        hideError()
      }
    }

    const row = document.createElement('div')
    row.className = 'node-row'

    const dot = document.createElement('span')
    dot.className = statusDotClass(node.status)

    const title = document.createElement('span')
    title.className = 'node-title'
    title.textContent = node.name

    row.appendChild(dot)
    row.appendChild(title)

    const meta = document.createElement('div')
    meta.className = 'node-meta'
    meta.textContent = node.kind === 'local-private'
      ? (node.status === 'online' ? '本机私有 · 运行中' : `本机私有 · ${node.status}`)
      : `${node.platform} · ${node.status}`

    btn.appendChild(row)
    btn.appendChild(meta)
    elNodeList.appendChild(btn)
  }

  if (!snapshot.hubUrl) {
    elHubStatus.textContent = 'Hub: 未配置（仅本机模式）'
  } else if (snapshot.hubConnected) {
    elHubStatus.textContent = `Hub: 已连接 · ${snapshot.hubUrl}`
  } else {
    elHubStatus.textContent = `Hub: 断开 · ${snapshot.hubError || snapshot.hubUrl}`
  }

  const active = snapshot.nodes.find((n) => n.id === snapshot.activeNodeId)
  if (active) {
    elActiveDot.className = statusDotClass(active.status)
    elActiveName.textContent = active.name
    elActiveDetail.textContent = active.detail || ''
    if (active.status === 'error') {
      elPlaceholderTitle.textContent = `${active.name} 启动或连接失败`
      elPlaceholderDesc.textContent = '请检查下方错误信息，或点击右上角「重连 / 刷新」重试。'
      showError(active.detail || '未知错误')
    } else if (active.status === 'starting') {
      elPlaceholderTitle.textContent = `正在启动 ${active.name}…`
      elPlaceholderDesc.textContent = '首次启动需要初始化 DSH Profile，请稍候。'
      hideError()
    } else {
      elPlaceholderTitle.textContent = active.name
      elPlaceholderDesc.textContent = active.detail || ''
    }
  } else {
    elActiveDot.className = 'dot dot-offline'
    elActiveName.textContent = '未选择节点'
    elActiveDetail.textContent = ''
  }
}

function showError(msg) {
  elPlaceholderError.textContent = msg
  elPlaceholderError.classList.remove('hidden')
}

function hideError() {
  elPlaceholderError.textContent = ''
  elPlaceholderError.classList.add('hidden')
}

async function openModal() {
  if (!currentSnapshot) return
  elInputHubUrl.value = currentSnapshot.hubUrl || ''
  const hasLocal = currentSnapshot.nodes.some((n) => n.kind === 'local-private')
  elInputEnableLocal.checked = hasLocal
  elDeviceId.textContent = currentSnapshot.deviceId
  elDevicePubKey.value = currentSnapshot.publicKeyPem
  elSaveToast.textContent = ''
  await api.setModalOpen(true)
  elModal.classList.remove('hidden')
}

async function closeModal() {
  elModal.classList.add('hidden')
  await api.setModalOpen(false)
}

document.getElementById('btn-refresh').onclick = async () => {
  const snap = await api.refreshHub()
  render(snap)
}

document.getElementById('btn-reload').onclick = async () => {
  const res = await api.reloadNode()
  if (!res.ok && res.error) showError(res.error)
}

document.getElementById('btn-devtools').onclick = () => {
  api.openDevTools()
}

document.getElementById('btn-settings').onclick = () => openModal()
document.getElementById('btn-close-modal').onclick = () => closeModal()
document.getElementById('btn-cancel-modal').onclick = () => closeModal()

document.getElementById('btn-copy-key').onclick = async () => {
  await api.copyPublicKey()
  elSaveToast.textContent = '已复制设备公钥 JSON'
}

document.getElementById('btn-save-settings').onclick = async () => {
  const snap = await api.saveSettings({
    hubUrl: elInputHubUrl.value.trim(),
    enableLocalPrivate: elInputEnableLocal.checked,
  })
  render(snap)
  elSaveToast.textContent = '已保存'
  setTimeout(() => {
    void closeModal()
  }, 350)
}

api.onSnapshot(render)
api.getSnapshot().then(render)

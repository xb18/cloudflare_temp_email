import { computed, ref, watch } from 'vue'
import { useEventListener, useStorage } from '@vueuse/core'
import { useGlobalState } from '../../store'
import { api } from '../../api'
import { useScopedI18n } from '@/i18n/app'

export function useWebPush() {
    const { settings, openSettings } = useGlobalState()
    const { t } = useScopedI18n('views.index.AccountSettings')
    const message = useMessage()
    const bindings = useStorage('webPushBindings', {}, undefined, { writeDefaults: false })
    const address = computed(() => settings.value.address)
    const publicKey = computed(() => openSettings.value.webPushPublicKey)
    const busy = ref(false)
    const enabled = computed(() => !!bindings.value[address.value])
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    const install = ios && !navigator.standalone && !window.matchMedia('(display-mode: standalone)').matches
    const supported = !install && window.isSecureContext && 'serviceWorker' in navigator
        && 'Notification' in window && 'PushManager' in window
    const hint = install ? 'pushInstall' : supported ? 'pushHint' : 'pushUnsupported'

    async function update(mailbox, method, subscription) {
        const previous = bindings.value[mailbox]
        if (mailbox !== address.value || (method !== 'POST' && !previous)) return
        const result = await api.fetch('/api/web_push', {
            method, showLoading: false,
            body: JSON.stringify({ address: mailbox, bindingId: previous?.bindingId, subscription }),
        })
        if (bindings.value[mailbox]?.bindingId !== previous?.bindingId) return
        if (method === 'DELETE' || !result) {
            delete bindings.value[mailbox]
            return
        }
        bindings.value[mailbox] = { ...result, key: subscription.toJSON().keys.p256dh }
    }

    async function getSubscription(manager, create) {
        const current = await manager.getSubscription()
        if (!current && !create) return null
        const key = atob(publicKey.value.replace(/-/g, '+').replace(/_/g, '/'))
        const applicationServerKey = Uint8Array.from(key, char => char.charCodeAt(0))
        const existing = current?.options?.applicationServerKey
        if (existing && (existing.byteLength !== applicationServerKey.length
            || new Uint8Array(existing).some((byte, i) => byte !== applicationServerKey[i]))) {
            await current.unsubscribe()
        } else if (current) {
            return current
        }
        return manager.subscribe({ userVisibleOnly: true, applicationServerKey })
    }

    let pending = false
    function finish() {
        busy.value = false
        if (pending) {
            pending = false
            check()
        }
    }

    async function toggle(value) {
        const mailbox = address.value
        if (busy.value || !mailbox) return
        busy.value = true
        try {
            if (!value) return await update(mailbox, 'DELETE')
            if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
                message.warning(t('pushPermission'))
                return
            }
            const registration = await navigator.serviceWorker.getRegistration()
            if (!registration?.active) throw new Error('Service Worker unavailable')
            const subscription = await getSubscription(registration.pushManager, true)
            await update(mailbox, 'POST', subscription)
        } catch {
            message.error(t('pushError'))
        } finally {
            finish()
        }
    }

    async function check() {
        const mailbox = address.value
        const binding = bindings.value[mailbox]
        if (!binding || !publicKey.value || !supported || document.hidden) return
        if (busy.value) {
            pending = true
            return
        }
        if (binding.expiresAt <= Date.now()) {
            delete bindings.value[mailbox]
            return
        }
        busy.value = true
        try {
            const registration = await navigator.serviceWorker.getRegistration()
            if (!registration?.active) return
            const subscription = Notification.permission === 'granted' && await getSubscription(registration.pushManager, false)
            if (!subscription) {
                await update(mailbox, 'DELETE')
            } else if (Date.now() >= binding.renewAt || subscription.toJSON().keys.p256dh !== binding.key) {
                await update(mailbox, 'PUT', subscription)
            }
        } catch {
            message.warning(t('pushError'))
        } finally {
            finish()
        }
    }

    watch([address, publicKey], check, { immediate: true })
    useEventListener(document, 'visibilitychange', check)
    return { enabled, supported, busy, toggle, hint }
}

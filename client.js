/**
 * dsh-window-restart — client half.
 *
 * Requirement one asks for a 「更多」 entry to the right of 「编辑」 in the
 * Windows caption menubar. That menubar is NOT part of the Web UI: the desktop
 * preload injects `<div data-windows-menu>` with an open Shadow DOM holding the
 * 「应用」/「编辑」 buttons, and each click is forwarded to the Electron main
 * process as `dsh-desktop:windows-menu`. There is no slot and no IPC to add a
 * third item, so this module renders its own button in the light DOM and docks
 * it against that host element's right edge (its `getBoundingClientRect()`
 * follows the `--dsh-windows-menu-start` variable the shell already animates).
 *
 * The dropdown is drawn by the page itself (the native popup only accepts the
 * two shipped menu names). Its single item asks the Host half to relaunch the
 * app, which the Host implements with a detached PowerShell helper — a real
 * quit + launch, not a page reload.
 */

window.__ModuleLoader__.load({
  id: 'dsh-window-restart',
  factory() {
    const STYLE_ID = 'dsh-window-restart-style'
    const MENU_HOST = '[data-windows-menu]'
    const ROOT_CLASS = 'dshwr-root'
    const CLIENT_HEADER = 'x-dsh-window-restart'

    /** Geometry of the caption bar; the shell exposes the same variables to its clip. */
    const CSS = `
.dshwr-root {
  position: fixed;
  top: 0;
  left: 48px;
  z-index: 1100;
  height: var(--dsh-windows-titlebar-height, 30px);
  display: none;
  align-items: center;
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  -webkit-app-region: no-drag;
}
.dshwr-btn {
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #666);
  font: inherit;
  font-size: 14px;
  cursor: default;
  -webkit-app-region: no-drag;
}
.dshwr-btn:hover,
.dshwr-btn[aria-expanded="true"] {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
  color: var(--dsw-alias-label-primary, #1f1f1f);
}
.dshwr-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #2477f2);
  outline-offset: -2px;
}
.dshwr-scrim {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: var(--dsh-windows-titlebar-height, 30px);
  z-index: 1099;
  background: transparent;
  -webkit-app-region: no-drag;
}
.dshwr-menu {
  position: fixed;
  z-index: 1101;
  min-width: 148px;
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.24));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  -webkit-app-region: no-drag;
}
.dshwr-item {
  display: block;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary, #1f1f1f);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.dshwr-item:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
}
.dshwr-item[disabled] {
  color: var(--dsw-alias-label-tertiary, #999);
  cursor: default;
}
.dshwr-check {
  display: flex;
  gap: 8px;
  align-items: center;
}
.dshwr-mark {
  display: inline-block;
  width: 14px;
  text-align: center;
  color: var(--dsw-alias-state-business-primary, #2477f2);
}
.dshwr-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.24));
}
`

    /** Inject the stylesheet once; returns a disposer. */
    function installStyle() {
      const existing = document.getElementById(STYLE_ID)
      if (existing !== null) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }

    /** The caption menubar host the preload injected, if it is present yet. */
    function menuHost() {
      return document.querySelector(MENU_HOST)
    }

    /**
     * Dock the 「更多」 button against the caption menubar.
     * The host is `position: fixed`, so its rect is what the shell reserved.
     */
    function place(root, host) {
      const rect = host.getBoundingClientRect()
      if (rect.width < 1) {
        root.style.display = 'none'
        return
      }
      root.style.left = `${Math.round(rect.right + 2)}px`
      root.style.display = 'flex'
    }

    return {
      apply(ctx) {
        ctx.effect(() => {
          const disposers = [installStyle()]
          let root
          let button
          let dropdown
          let scrim
          let closedByOutside
          let watchedHost
          let observer
          let timer

          const removeDropdown = () => {
            if (dropdown !== undefined) {
              dropdown.remove()
              dropdown = undefined
            }
            if (scrim !== undefined) {
              scrim.remove()
              scrim = undefined
            }
            if (closedByOutside !== undefined) {
              document.removeEventListener('pointerdown', closedByOutside, true)
              closedByOutside = undefined
            }
            if (button !== undefined) button.setAttribute('aria-expanded', 'false')
          }

          const restart = async (item) => {
            item.textContent = '正在重启…'
            item.disabled = true
            try {
              await fetch('/dsh-window-restart/restart', {
                method: 'POST',
                headers: { [CLIENT_HEADER]: '1', 'content-type': 'application/json' },
                body: '{}',
              })
            } catch {
              item.textContent = '重启失败'
              item.disabled = false
              return
            }
            item.textContent = '已请求重启'
          }

          const openDropdown = () => {
            removeDropdown()
            const rect = button.getBoundingClientRect()
            dropdown = document.createElement('div')
            dropdown.className = 'dshwr-menu'
            dropdown.setAttribute('role', 'menu')
            const remember = document.createElement('button')
            remember.type = 'button'
            remember.className = 'dshwr-item dshwr-check'
            remember.setAttribute('role', 'menuitemcheckbox')
            remember.setAttribute('aria-checked', 'false')
            const mark = document.createElement('span')
            mark.className = 'dshwr-mark'
            const rememberLabel = document.createElement('span')
            rememberLabel.textContent = '记住窗口大小与位置'
            remember.append(mark, rememberLabel)

            const applyRemember = (on) => {
              remember.setAttribute('aria-checked', on ? 'true' : 'false')
              mark.textContent = on ? '✓' : ''
            }

            remember.addEventListener('click', async () => {
              const next = remember.getAttribute('aria-checked') !== 'true'
              applyRemember(next)
              try {
                await fetch('/dsh-window-restart/settings', {
                  method: 'PUT',
                  headers: { [CLIENT_HEADER]: '1', 'content-type': 'application/json' },
                  body: JSON.stringify({ rememberWindow: next }),
                })
              } catch {
                applyRemember(!next)
              }
            })

            void fetch('/dsh-window-restart/settings')
              .then((response) => (response.ok ? response.json() : null))
              .then((payload) => {
                if (payload?.ok === true) applyRemember(payload.settings?.rememberWindow !== false)
              })
              .catch(() => {})

            const separator = document.createElement('div')
            separator.className = 'dshwr-sep'

            const item = document.createElement('button')
            item.type = 'button'
            item.className = 'dshwr-item'
            item.setAttribute('role', 'menuitem')
            item.textContent = '重启'
            item.addEventListener('click', () => {
              void restart(item)
            })
            dropdown.append(remember, separator, item)
            document.body.append(dropdown)
            dropdown.style.left = `${Math.round(rect.left)}px`
            dropdown.style.top = `${Math.round(rect.bottom + 4)}px`
            // The caption bar is an Electron drag region: a press on its blank
            // area never reaches the renderer, so no pointerdown listener can
            // dismiss the menu there. A no-drag scrim laid over the bar while
            // the menu is open turns those presses back into real events. It is
            // removed with the menu, so dragging the window keeps working.
            scrim = document.createElement('div')
            scrim.className = 'dshwr-scrim'
            scrim.addEventListener('pointerdown', () => removeDropdown(), true)
            document.body.append(scrim)
            button.setAttribute('aria-expanded', 'true')
            closedByOutside = (event) => {
              if (dropdown !== undefined && event.target instanceof Node && dropdown.contains(event.target)) return
              if (root !== undefined && event.target instanceof Node && root.contains(event.target)) return
              removeDropdown()
            }
            document.addEventListener('pointerdown', closedByOutside, true)
            item.focus()
          }

          const onKey = (event) => {
            if (event.key === 'Escape') {
              removeDropdown()
              button?.focus()
            }
          }

          const build = () => {
            if (root !== undefined) return
            root = document.createElement('div')
            root.className = ROOT_CLASS
            button = document.createElement('button')
            button.type = 'button'
            button.className = 'dshwr-btn'
            button.textContent = '更多'
            button.setAttribute('aria-haspopup', 'menu')
            button.setAttribute('aria-expanded', 'false')
            button.addEventListener('click', (event) => {
              event.preventDefault()
              if (dropdown !== undefined) removeDropdown()
              else openDropdown()
            })
            root.append(button)
            document.body.append(root)
            document.addEventListener('keydown', onKey, true)
            document.addEventListener('resize', sync)
          }

          const sync = () => {
            const host = menuHost()
            if (host === null) {
              if (root !== undefined) root.style.display = 'none'
              return
            }
            build()
            place(root, host)
          }

          // The preload mounts the menubar after the document exists, and
          // re-mounts it when the language changes: follow the body.
          observer = new MutationObserver(sync)
          observer.observe(document.body, { childList: true, subtree: false })
          timer = window.setInterval(sync, 500)
          sync()

          disposers.push(() => {
            observer?.disconnect()
            if (timer !== undefined) window.clearInterval(timer)
            removeDropdown()
            document.removeEventListener('keydown', onKey, true)
            document.removeEventListener('resize', sync)
            root?.remove()
            root = undefined
            button = undefined
            if (watchedHost !== undefined) watchedHost = undefined
          })

          return () => {
            for (const dispose of disposers.reverse()) dispose()
          }
        }, 'dsh-window-restart: caption menu')
      },
    }
  },
})

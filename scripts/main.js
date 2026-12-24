const ID = 'coc7-alternative-initiative'
const SOCKET = `module.${ID}`
const COLORS = {
  pc: ['Player characters', '#3b82f6'],
  friendly: ['Friendly actors', '#22a06b'],
  neutral: ['Neutral actors', '#c9a227'],
  hostile: ['Hostile actors', '#c0392b']
}

/* ---------- Settings ---------- */

function applyColors () {
  for (const key of Object.keys(COLORS)) {
    const value = game.settings.get(ID, `color-${key}`)
    document.documentElement.style.setProperty(`--cai-${key}`, String(value ?? COLORS[key][1]))
  }
}

function rerender () {
  ui.combat?.render()
  ui.combat?.popout?.render()
}

Hooks.once('init', () => {
  for (const [key, [name, initial]] of Object.entries(COLORS)) {
    game.settings.register(ID, `color-${key}`, {
      name: `${name}: color`,
      scope: 'world',
      config: true,
      type: new foundry.data.fields.ColorField({ required: true, nullable: false, initial }),
      onChange: applyColors
    })
  }
  game.settings.register(ID, 'autoNextRound', {
    name: 'Start the next round automatically',
    hint: 'When everyone who is not defeated has acted, advance to the next round.',
    scope: 'world',
    config: true,
    type: Boolean,
    default: true
  })
})

Hooks.once('init', () => {
  const world = (key, data) => game.settings.register(ID, key, { scope: 'world', config: true, onChange: rerender, ...data })
  world('nextMode', {
    name: 'Next actor',
    hint: 'Who decides the next turn. The GM can always overrule.',
    type: String,
    choices: { free: 'Anyone volunteers', nominate: 'Whoever ends their turn chooses' },
    default: 'free'
  })
  world('nomineeSide', {
    name: 'Who can be chosen',
    hint: 'Only used when the next actor is chosen. PCs and friendly actors are one side. If that side has nobody left, anyone can be chosen.',
    type: String,
    choices: { any: 'Anyone who has not acted', same: 'Only the same side' },
    default: 'any'
  })
  world('opener', {
    name: 'New round',
    hint: 'Who decides who goes first in the next round.',
    type: String,
    choices: {
      free: 'Open to anyone',
      last: 'The last actor chooses (may choose themselves)',
      lastOther: 'The last actor chooses someone else'
    },
    default: 'free'
  })
  world('panToToken', { name: 'Pan to the acting token', type: Boolean, default: true })
})

Hooks.once('ready', () => {
  applyColors()
  game.socket.on(SOCKET, (data, senderId) => {
    if (game.users.activeGM?.id !== game.user.id) return
    enqueue(data, game.users.get(senderId ?? data.userId))
  })
  rerender()
})

/* ---------- State ---------- */

const hasActed = (combat, c) => c.getFlag(ID, 'actedRound') === combat.round
// The flag is the source of truth: core shifts combat.turn when combatants are
// deleted or other code calls nextTurn()
function activeId (combat) {
  const id = combat.getFlag(ID, 'activeId')
  return id && combat.combatants.get(id) ? id : null
}

// The GM's color setting decides whether card text has to be dark
function isLight (key) {
  const hex = String(game.settings.get(ID, `color-${key}`))
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
  return (r * 299 + g * 587 + b * 114) / 1000 > 150
}

function playerName (c) {
  const players = game.users.filter(u => !u.isGM)
  const user = players.find(u => u.character && u.character.id === c.actorId) ??
    players.find(u => c.actor?.testUserPermission(u, 'OWNER'))
  return user?.name ?? ''
}

function category (c) {
  const disposition = c.token?.disposition ?? c.actor?.prototypeToken?.disposition
  const { HOSTILE, FRIENDLY } = CONST.TOKEN_DISPOSITIONS
  if (c.hasPlayerOwner && disposition !== HOSTILE) return 'pc'
  if (disposition === HOSTILE) return 'hostile'
  if (disposition === FRIENDLY) return 'friendly'
  return 'neutral' // includes "secret", so it is not revealed to players
}

const setting = key => game.settings.get(ID, key)
const side = c => (['pc', 'friendly'].includes(category(c)) ? 'party' : category(c))

// The combatant whose controller may pick the next actor, if any
function chooser (combat) {
  const id = combat.getFlag(ID, 'chooser')
  return id ? combat.combatants.get(id) ?? null : null
}

function canStart (combat, user, target) {
  if (hasActed(combat, target) || activeId(combat) === target.id) return false
  if (user.isGM) return true
  if (activeId(combat) !== null || target.isDefeated) return false
  const picker = chooser(combat)
  if (!picker) return target.testUserPermission(user, 'OWNER')
  if (target.hidden || !picker.testUserPermission(user, 'OWNER')) return false

  let pool = combat.combatants.filter(c => !c.isDefeated && !hasActed(combat, c))
  const narrow = test => {
    const result = pool.filter(test)
    if (result.length) pool = result
  }
  if (!hasActed(combat, picker)) { // opening a new round
    if (setting('opener') === 'lastOther') narrow(c => c.id !== picker.id)
  } else if (setting('nomineeSide') === 'same') {
    narrow(c => side(c) === side(picker))
  }
  return pool.some(c => c.id === target.id)
}

/* ---------- Actions (always executed by the active GM) ---------- */

let queue = Promise.resolve()

function enqueue (data, user) {
  queue = queue.then(() => perform(data, user)).catch(err => console.error(`${ID} |`, err))
}

function request (action, combat, combatantId = null) {
  const data = { action, combatId: combat.id, combatantId, round: combat.round, userId: game.user.id }
  if (!game.users.activeGM) return ui.notifications.warn('A Game Master must be connected.')
  if (game.users.activeGM.id === game.user.id) enqueue(data, game.user)
  else game.socket.emit(SOCKET, data)
}

async function perform ({ action, combatId, combatantId, round }, user) {
  const combat = game.combats.get(combatId)
  // Ignore clicks made before the round changed
  if (!user || !combat?.started || combat.round !== round) return

  if (action === 'reset') {
    if (!user.isGM) return
    const updates = combat.combatants.map(c => ({ _id: c.id, [`flags.${ID}.actedRound`]: 0 }))
    await combat.updateEmbeddedDocuments('Combatant', updates)
    await combat.update({ [`flags.${ID}.chooser`]: null, [`flags.${ID}.lastActor`]: null })
    return setTurn(combat, null)
  }

  const combatant = combat.combatants.get(combatantId)
  if (!combatant) return
  const isActive = activeId(combat) === combatant.id
  // Starting a turn has its own rules: a chooser may start someone else's
  if (action !== 'start' && !user.isGM && !combatant.testUserPermission(user, 'OWNER')) return

  switch (action) {
    case 'start':
      if (!canStart(combat, user, combatant)) return
      return setTurn(combat, combatant.id)
    case 'end':
      if (!isActive) return
      await combatant.setFlag(ID, 'actedRound', combat.round)
      await combat.update({
        [`flags.${ID}.lastActor`]: combatant.id,
        [`flags.${ID}.chooser`]: setting('nextMode') === 'nominate' ? combatant.id : null
      })
      await setTurn(combat, null)
      return checkRoundOver(combat)
    case 'cancel':
      if (isActive) return setTurn(combat, null)
      return
    case 'done':
      if (!user.isGM) return
      await combatant.setFlag(ID, 'actedRound', combat.round)
      return checkRoundOver(combat)
    case 'undo':
      if (!user.isGM) return
      return combatant.setFlag(ID, 'actedRound', 0)
  }
}

function setTurn (combat, id) {
  const turn = id ? combat.turns.findIndex(c => c.id === id) : null
  return combat.update({ turn, [`flags.${ID}.activeId`]: id }, { direction: 1, worldTime: { delta: 0 } })
}

async function checkRoundOver (combat) {
  if (!game.settings.get(ID, 'autoNextRound') || activeId(combat) !== null) return
  const waiting = combat.combatants.some(c => !c.isDefeated && !hasActed(combat, c))
  if (!waiting) await combat.nextRound()
}

// Nobody is active at the start of a round: the table decides who goes first
Hooks.on('preUpdateCombat', (combat, changes) => {
  if ('round' in changes && changes.round !== combat.round) {
    changes.turn = null
    foundry.utils.setProperty(changes, `flags.${ID}.activeId`, null)
    const forward = combat.round >= 1 && changes.round > combat.round
    const opens = forward && setting('opener') !== 'free'
    foundry.utils.setProperty(changes, `flags.${ID}.chooser`, opens ? combat.getFlag(ID, 'lastActor') ?? null : null)
    foundry.utils.setProperty(changes, `flags.${ID}.lastActor`, null)
  }
})

// Every client pans for itself, so players are never shown a token they cannot see
Hooks.on('updateCombat', (combat, changes) => {
  const id = changes.flags?.[ID]?.activeId
  if (!id || !setting('panToToken') || combat !== ui.combat?.viewed) return
  const combatant = combat.combatants.get(id)
  const token = combatant?.token?.object
  if (!token || combatant.token.parent !== canvas.scene) return
  if (!game.user.isGM && (combatant.hidden || !token.visible)) return
  canvas.animatePan({ x: token.center.x, y: token.center.y, duration: 500 })
})

// Keep the token turn marker on the acting combatant after a deletion
Hooks.on('deleteCombatant', combatant => {
  const combat = combatant.parent
  if (game.users.activeGM?.id !== game.user.id || !combat?.started) return
  queue = queue.then(() => setTurn(combat, activeId(combat))).catch(err => console.error(`${ID} |`, err))
})

/* ---------- Combat tracker ---------- */

function button (icon, label, onClick, extra = '', text = '') {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = `cai-button ${extra}`
  el.innerHTML = `<i class="fa-solid ${icon}" inert></i>${text ? `<span>${text}</span>` : ''}`
  el.dataset.tooltip = label
  el.setAttribute('aria-label', label)
  el.addEventListener('click', event => {
    event.preventDefault()
    event.stopPropagation() // do not trigger the row's own click
    onClick()
  })
  el.addEventListener('dblclick', event => event.stopPropagation())
  return el
}

Hooks.on('renderCombatTracker', (app, element) => {
  element.querySelectorAll('.cai-actions, .cai-reset, .cai-status, .cai-player').forEach(el => el.remove())
  const combat = app.viewed
  element.classList.toggle('cai-running', !!combat?.started)
  const list = element.querySelector('ol.combat-tracker')
  if (!combat || !list) return

  const active = combat.started ? activeId(combat) : null
  const groups = [[], [], [], []] // active, waiting, acted, defeated

  for (const row of list.querySelectorAll(':scope > li[data-combatant-id]')) {
    const c = combat.combatants.get(row.dataset.combatantId)
    if (!c) continue
    row.classList.add('cai-row', `cai-${category(c)}`)
    const isActive = c.id === active
    if (combat.started) row.classList.toggle('active', isActive)
    row.classList.toggle('cai-light', isLight(category(c)))
    if (category(c) === 'pc') {
      const player = document.createElement('span')
      player.className = 'cai-player'
      player.textContent = playerName(c)
      row.querySelector('.token-name .name')?.after(player)
    }
    const acted = combat.started && hasActed(combat, c)
    row.classList.toggle('cai-active', isActive)
    row.classList.toggle('cai-acted', acted && !isActive)
    groups[isActive ? 0 : c.isDefeated ? 3 : acted ? 2 : 1].push(row)

    const startable = combat.started && !isActive && !acted && canStart(combat, game.user, c)
    if (!combat.started || !(game.user.isGM || c.isOwner || startable)) continue
    const actions = document.createElement('div')
    actions.className = 'cai-actions'
    const add = (icon, label, action, extra, text) =>
      actions.append(button(icon, label, () => request(action, combat, c.id), extra, text))

    if (isActive) {
      add('fa-check', 'End turn', 'end', 'cai-go', 'End turn')
      add('fa-xmark', 'Cancel turn (has not acted)', 'cancel', '', 'Cancel')
    } else if (acted) {
      if (game.user.isGM) add('fa-rotate-left', 'Allow to act again', 'undo', '', 'Act again')
    } else {
      if (startable && !c.isDefeated) {
        const label = chooser(combat) ? 'Choose' : 'Take turn'
        add(chooser(combat) ? 'fa-hand-point-right' : 'fa-play', label, 'start', '', label)
      }
      if (game.user.isGM) add('fa-forward', 'Mark as acted (skip)', 'done', 'cai-side', 'Skip')
    }
    if (actions.childElementCount) row.append(actions)
  }

  list.append(...groups.flat())

  if (combat.started) {
    const status = document.createElement('div')
    status.className = 'cai-status'
    const name = list.querySelector('li.cai-active .token-name .name')?.textContent.trim()
    const picker = chooser(combat)
    const pickerName = picker &&
      list.querySelector(`li[data-combatant-id="${picker.id}"] .token-name .name`)?.textContent.trim()
    let waiting = 'Who acts next?'
    if (picker) {
      const who = pickerName || 'The GM'
      waiting = hasActed(combat, picker) ? `${who} chooses who acts next` : `${who} chooses who opens the round`
    }
    status.textContent = name
      ? `Acting: ${name}`
      : groups[1].length ? waiting : 'Everyone has acted: start the next round'
    list.before(status)
  }

  if (game.user.isGM && combat.started) {
    const reset = document.createElement('button')
    reset.type = 'button'
    reset.className = 'cai-reset'
    reset.innerHTML = '<i class="fa-solid fa-arrows-rotate" inert></i> Reset this round'
    reset.addEventListener('click', () => request('reset', combat))
    list.before(reset)
  }
})

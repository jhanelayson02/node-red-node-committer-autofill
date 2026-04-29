const fs = require('fs')
const path = require('path')
const os = require('os')

module.exports = function(RED) {
  const userDir = RED.settings.userDir || path.join(os.homedir(), '.node-red')
  const SESSIONS_PATH = path.join(userDir, '.sessions.json')
  const USERS_CONFIG_PATH = path.join(userDir, '.config.users.json')

  const helpers = {
    readJsonSafe(filePath) {
      let output = false

      try {
        if (!fs.existsSync(filePath)) {
          return output
        }

        const raw = fs.readFileSync(filePath, 'utf8')

        if (!raw.trim()) {
          return output
        }

        output = JSON.parse(raw)
      } catch (err) {
        RED.log.warn(`[autofill-committer] Could not read ${filePath}: ${err.message}`)
      }

      return output
    },

    writeJsonSafe(filePath, data) {
      let output = false

      try {
        const tmp = filePath + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify(data, null, 4))
        fs.renameSync(tmp, filePath)
        output = true
      } catch (err) {
        RED.log.error(`[autofill-committer] Failed to write ${filePath}: ${err.message}`)
      }

      return output
    },

    // Derive a display name from an email local-part: jane.doe@x -> "Jane Doe".
    nameFromEmail(email) {
      let output = ''

      if (email && typeof email === 'string') {
        const local = email.split('@')[0] || ''
        output = local
          .split(/[._\-+]/)
          .filter(Boolean)
          .map(s => s.charAt(0).toUpperCase() + s.slice(1))
          .join(' ')
          .trim()
      }

      return output
    },

    // Pull the unique set of session user identifiers (emails) from .sessions.json.
    activeSessionUsers(sessions) {
      const users = new Set()

      if (sessions && typeof sessions === 'object') {
        const now = Date.now()

        for (const key of Object.keys(sessions)) {
          const s = sessions[key]

          if (!s || typeof s !== 'object') {
            continue
          }

          // Skip expired tokens if an expiry is present.
          if (typeof s.expires === 'number' && s.expires > 0 && s.expires < now) {
            continue
          }

          if (typeof s.user === 'string' && s.user.includes('@')) {
            users.add(s.user)
          }
        }
      }

      return users
    }
  }

  async function syncCommittersFromSessions() {
    const sessions = helpers.readJsonSafe(SESSIONS_PATH)

    if (!sessions) {
      RED.log.debug('[autofill-committer] No sessions data; skipping sync.')

      return { changed: false, updated: [] }
    }

    const sessionUsers = helpers.activeSessionUsers(sessions)

    if (sessionUsers.size === 0) {
      RED.log.debug('[autofill-committer] No active session users; skipping sync.')

      return { changed: false, updated: [] }
    }

    const usersConfig = helpers.readJsonSafe(USERS_CONFIG_PATH) || {}

    // Pull defaults from the global "_" entry so we can fall back to its name
    // when an email's local-part doesn't yield a usable display name.
    const defaultsGit = (usersConfig._ && usersConfig._.git) || {}
    const defaultUser = defaultsGit.user || defaultsGit.globalUser || {}
    const defaultName = defaultUser.name || ''

    let changed = false
    const updated = []

    for (const email of sessionUsers) {
      const derivedName = helpers.nameFromEmail(email) || defaultName || email
      const entry = (usersConfig[email] && typeof usersConfig[email] === 'object') ? usersConfig[email] : {}
      const git = (entry.git && typeof entry.git === 'object') ? entry.git : {}
      const user = (git.user && typeof git.user === 'object') ? git.user : {}
      const globalUser = (git.globalUser && typeof git.globalUser === 'object') ? git.globalUser : {}

      // Only fill in fields that are missing/empty — never overwrite a name
      // the user has already configured for themselves.
      const nextUserName = user.name && user.name.trim() ? user.name : derivedName
      const nextUserEmail = user.email && user.email.trim() ? user.email : email
      const nextGlobalName = globalUser.name && globalUser.name.trim() ? globalUser.name : derivedName
      const nextGlobalEmail = globalUser.email && globalUser.email.trim() ? globalUser.email : email

      const userChanged = nextUserName !== user.name || nextUserEmail !== user.email
      const globalChanged = nextGlobalName !== globalUser.name || nextGlobalEmail !== globalUser.email

      if (userChanged || globalChanged) {
        git.user = { name: nextUserName, email: nextUserEmail }
        git.globalUser = { name: nextGlobalName, email: nextGlobalEmail }
        entry.git = git
        usersConfig[email] = entry
        changed = true
        updated.push({ email, name: nextUserName })
      }
    }

    if (changed) {
      await new Promise(resolve => setTimeout(resolve, 5000))
      const ok = helpers.writeJsonSafe(USERS_CONFIG_PATH, usersConfig)

      if (ok) {
        for (const u of updated) {
          RED.log.info(`[autofill-committer] Filled git committer for ${u.email} (${u.name})`)
        }
      }
    }

    return { changed, updated }
  }

  // Run once at startup, then watch the sessions file for new logins.
  syncCommittersFromSessions().catch(err => {
    RED.log.error(`[autofill-committer] Initial sync failed: ${err.message}`)
  })

  try {
    fs.watchFile(SESSIONS_PATH, { interval: 5000 }, (curr, prev) => {
      if (curr.mtimeMs === prev.mtimeMs) {
        return
      }

      syncCommittersFromSessions().catch(err => {
        RED.log.error(`[autofill-committer] Watcher sync failed: ${err.message}`)
      })
    })
  } catch (err) {
    RED.log.warn(`[autofill-committer] Could not watch ${SESSIONS_PATH}: ${err.message}`)
  }

  // Manual trigger so admins can force a re-sync without restarting Node-RED.
  RED.httpAdmin.post('/autofill-committer/sync', async (req, res) => {
    try {
      const result = await syncCommittersFromSessions()
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message })
    }
  })

  RED.plugins.registerPlugin('node-red-node-committer-autofill', {
    type: 'node-committer-autofill',
  })
}

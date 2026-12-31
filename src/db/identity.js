// Vínculo entre o ID de telefone (@s.whatsapp.net) e o @lid de uma mesma pessoa.
// Em tempo de execução nada é movido: se os dois lados já têm dados, o par fica pendente
// (canonical_jid NULL) até rodar `scripts/merge-profiles.js`.

export function createIdentityStore(db) {
  const findCanonical = db.prepare(
    'SELECT canonical_jid FROM user_links WHERE (lid_jid = @id OR pn_jid = @id) AND canonical_jid IS NOT NULL',
  );
  const findLink = db.prepare('SELECT 1 FROM user_links WHERE lid_jid = ? OR pn_jid = ?');
  const insertLink = db.prepare(
    'INSERT INTO user_links (lid_jid, pn_jid, canonical_jid) VALUES (?, ?, ?)',
  );
  const pendingStmt = db.prepare(
    'SELECT lid_jid, pn_jid FROM user_links WHERE canonical_jid IS NULL ORDER BY lid_jid',
  );
  const findByAnyStmt = db.prepare(`
    SELECT lid_jid, pn_jid, canonical_jid FROM user_links
    WHERE lid_jid = ? OR pn_jid = ? OR canonical_jid = ?
    LIMIT 1
  `);
  const hasData = db.prepare(`
    SELECT EXISTS (SELECT 1 FROM game_wins WHERE user_id = @id)
      OR EXISTS (SELECT 1 FROM user_items WHERE user_jid = @id)
      OR EXISTS (SELECT 1 FROM vip_users WHERE user_jid = @id)
      OR EXISTS (SELECT 1 FROM vip_slots WHERE user_jid = @id)
      OR EXISTS (
        SELECT 1 FROM user_profiles WHERE user_jid = @id AND (
          coins > 0 OR hints > 0 OR skips > 0 OR xp > 0 OR daily_streak > 0
          OR last_daily_at IS NOT NULL OR bio <> '' OR equipped_bg <> 'default'
          OR equipped_frame IS NOT NULL OR equipped_theme <> 'padrao'
        )
      ) AS found
  `);

  const resolve = (id) => findCanonical.get({ id })?.canonical_jid ?? id;

  /**
   * Devolve preferencialmente o JID de telefone (@s.whatsapp.net) de uma pessoa.
   * É esse formato que o WhatsApp/Baileys usa para transformar "@número" em menção clicável.
   * Sem vínculo conhecido, mantém o próprio ID recebido.
   */
  function resolvePhone(id) {
    if (!id) return id;
    const raw = String(id).trim();
    if (!raw) return id;
    if (raw.endsWith('@s.whatsapp.net')) return raw;
    const direct = findByAnyStmt.get(raw, raw, raw);
    if (direct?.pn_jid) return direct.pn_jid;
    const canonical = resolve(raw);
    if (canonical?.endsWith('@s.whatsapp.net')) return canonical;
    const viaCanonical = canonical ? findByAnyStmt.get(canonical, canonical, canonical) : null;
    if (viaCanonical?.pn_jid) return viaCanonical.pn_jid;
    return canonical || raw;
  }

  /** Recebe os IDs conhecidos de uma pessoa; só age se houver um @lid e um número. */
  function link(ids) {
    const lid = ids.find((id) => id?.endsWith('@lid'));
    const pn = ids.find((id) => id?.endsWith('@s.whatsapp.net'));
    // Um vínculo já existente nunca é sobrescrito.
    if (!lid || !pn || findLink.get(lid, pn)) return;
    const lidHasData = hasData.get({ id: lid }).found;
    const pnHasData = hasData.get({ id: pn }).found;
    const canonical = lidHasData && pnHasData ? null : pnHasData ? pn : lid;
    insertLink.run(lid, pn, canonical);
  }

  const mergeWins = db.prepare(`
    INSERT INTO game_wins (group_id, game_id, user_id, user_name, wins)
    SELECT group_id, game_id, @to, user_name, wins FROM game_wins WHERE user_id = @from
    ON CONFLICT(group_id, game_id, user_id) DO UPDATE SET
      wins = wins + excluded.wins,
      user_name = COALESCE(user_name, excluded.user_name)
  `);
  const mergeItems = db.prepare(`
    INSERT INTO user_items (user_jid, item_id, purchased_at)
    SELECT @to, item_id, purchased_at FROM user_items WHERE user_jid = @from
    ON CONFLICT(user_jid, item_id) DO UPDATE SET
      purchased_at = MIN(purchased_at, excluded.purchased_at)
  `);
  const mergeVip = db.prepare(`
    INSERT INTO vip_users (user_jid, granted_at, tier, expires_at, daily_budget_brl, granted_by)
    SELECT @to, granted_at, tier, expires_at, daily_budget_brl, granted_by
    FROM vip_users WHERE user_jid = @from
    ON CONFLICT(user_jid) DO UPDATE SET
      granted_at = COALESCE(MIN(vip_users.granted_at, excluded.granted_at), vip_users.granted_at, excluded.granted_at),
      tier = CASE
        WHEN vip_users.tier = 'vip+' OR excluded.tier = 'vip+' THEN 'vip+'
        ELSE COALESCE(vip_users.tier, excluded.tier, 'vip')
      END,
      expires_at = CASE
        WHEN vip_users.expires_at IS NULL OR vip_users.expires_at = '' THEN excluded.expires_at
        WHEN excluded.expires_at IS NULL OR excluded.expires_at = '' THEN vip_users.expires_at
        WHEN excluded.expires_at > vip_users.expires_at THEN excluded.expires_at
        ELSE vip_users.expires_at
      END,
      daily_budget_brl = MAX(COALESCE(vip_users.daily_budget_brl, 0), COALESCE(excluded.daily_budget_brl, 0)),
      granted_by = COALESCE(vip_users.granted_by, excluded.granted_by)
  `);
  const mergeVipSlots = db.prepare(`
    INSERT INTO vip_slots (group_jid, user_jid, granted_by, granted_at)
    SELECT group_jid, @to, granted_by, granted_at FROM vip_slots WHERE user_jid = @from
    ON CONFLICT(group_jid, user_jid) DO NOTHING
  `);
  const transferVipGroupOwnership = db.prepare(
    'UPDATE vip_groups SET owner_jid = @to WHERE owner_jid = @from',
  );
  const mergeGroupXp = db.prepare(`
    INSERT INTO group_message_xp (
      group_id, user_id, user_name, xp, messages, last_message_at, updated_at
    )
    SELECT group_id, @to, user_name, xp, messages, last_message_at, updated_at
    FROM group_message_xp WHERE user_id = @from
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      xp = xp + excluded.xp,
      messages = messages + excluded.messages,
      user_name = COALESCE(group_message_xp.user_name, excluded.user_name),
      last_message_at = MAX(COALESCE(last_message_at, ''), COALESCE(excluded.last_message_at, '')),
      updated_at = MAX(COALESCE(updated_at, ''), COALESCE(excluded.updated_at, ''))
  `);
  const rowsOf = (table, column, id) => db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).all(id);
  const totals = () => db.prepare(`
    SELECT
      (SELECT TOTAL(coins) FROM user_profiles) AS coins,
      (SELECT TOTAL(xp) FROM user_profiles) AS xp,
      (SELECT TOTAL(hints) FROM user_profiles) AS hints,
      (SELECT TOTAL(skips) FROM user_profiles) AS skips,
      (SELECT TOTAL(wins) FROM game_wins) AS wins
  `).get();

  const latest = (a, b) => (!a ? b : !b ? a : Date.parse(b) > Date.parse(a) ? b : a);

  function mergeProfile(from, to) {
    const source = db.prepare('SELECT * FROM user_profiles WHERE user_jid = ?').get(from);
    if (!source) return;
    db.prepare("INSERT OR IGNORE INTO user_profiles (user_jid, equipped_theme) VALUES (?, 'padrao')").run(to);
    const target = db.prepare('SELECT * FROM user_profiles WHERE user_jid = ?').get(to);
    db.prepare(`
      UPDATE user_profiles SET
        user_name = @user_name, coins = @coins, hints = @hints, skips = @skips, xp = @xp,
        daily_streak = @daily_streak, last_daily_at = @last_daily_at, bio = @bio,
        equipped_bg = @equipped_bg, equipped_frame = @equipped_frame, equipped_theme = @equipped_theme
      WHERE user_jid = @user_jid
    `).run({
      user_jid: to,
      user_name: target.user_name || source.user_name,
      coins: target.coins + source.coins,
      hints: target.hints + source.hints,
      skips: target.skips + source.skips,
      xp: target.xp + source.xp,
      daily_streak: Math.max(target.daily_streak, source.daily_streak),
      last_daily_at: latest(target.last_daily_at, source.last_daily_at),
      bio: target.bio || source.bio,
      equipped_bg: target.equipped_bg !== 'default' ? target.equipped_bg : source.equipped_bg,
      equipped_frame: target.equipped_frame || source.equipped_frame,
      equipped_theme: target.equipped_theme !== 'padrao' ? target.equipped_theme : source.equipped_theme,
    });
  }

  /** Mescla todos os pares pendentes no @lid, numa única transação. */
  const mergePending = db.transaction(() => {
    const before = totals();
    const report = [];
    for (const { lid_jid: to, pn_jid: from } of pendingStmt.all()) {
      const original = {
        profile: rowsOf('user_profiles', 'user_jid', from),
        wins: rowsOf('game_wins', 'user_id', from),
        items: rowsOf('user_items', 'user_jid', from),
        vip: rowsOf('vip_users', 'user_jid', from),
        targetProfile: rowsOf('user_profiles', 'user_jid', to),
      };
      const owned = new Set(rowsOf('user_items', 'user_jid', to).map((row) => row.item_id));
      const duplicateItems = original.items.map((row) => row.item_id).filter((id) => owned.has(id));
      db.prepare('INSERT INTO merged_profiles_archive (user_jid, data, merged_at) VALUES (?, ?, ?)')
        .run(from, JSON.stringify(original), new Date().toISOString());

      mergeProfile(from, to);
      mergeWins.run({ from, to });
      mergeItems.run({ from, to });
      mergeVip.run({ from, to });
      mergeVipSlots.run({ from, to });
      transferVipGroupOwnership.run({ from, to });
      mergeGroupXp.run({ from, to });
      db.prepare('DELETE FROM user_profiles WHERE user_jid = ?').run(from);
      db.prepare('DELETE FROM game_wins WHERE user_id = ?').run(from);
      db.prepare('DELETE FROM user_items WHERE user_jid = ?').run(from);
      db.prepare('DELETE FROM vip_users WHERE user_jid = ?').run(from);
      db.prepare('DELETE FROM vip_slots WHERE user_jid = ?').run(from);
      db.prepare('DELETE FROM group_message_xp WHERE user_id = ?').run(from);
      db.prepare('UPDATE user_links SET canonical_jid = ? WHERE lid_jid = ?').run(to, to);
      report.push({ from, to, duplicateItems });
    }
    const after = totals();
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error(`totais mudaram na mesclagem: ${JSON.stringify({ before, after })}`);
    }
    return { merged: report, totals: after };
  });

  return {
    resolve,
    resolvePhone,
    link,
    pending: () => pendingStmt.all(),
    mergePending: () => mergePending(),
  };
}

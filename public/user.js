// Loads the signed-in user's profile (name + photo) and populates the dashboard header.
window.__TOGETHER_ME__ = null;

function isValidPictureUrl(url) {
  return typeof url === 'string' && /^(https?:\/\/|\/)/i.test(url.trim());
}

(async () => {
  try {
    const r = await fetch('/api/me', { credentials: 'same-origin' });
    if (r.status === 401) {
      const next = location.search ? `?next=${encodeURIComponent(location.pathname + location.search)}` : '';
      location.replace('/login' + next);
      return;
    }
    const me = await r.json();
    window.__TOGETHER_ME__ = me;

    const pill = document.getElementById('userPill');
    const nameEl = document.getElementById('who');
    const avatarEl = document.getElementById('whoAvatar');
    const fallbackEl = document.getElementById('whoInitials');

    const displayName = (me.name || 'Member').trim();
    if (nameEl) nameEl.textContent = displayName;

    const initials = displayName
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() || '')
      .join('') || 'M';

    if (fallbackEl) fallbackEl.textContent = initials;

    if (isValidPictureUrl(me.picture) && avatarEl) {
      avatarEl.hidden = false;
      if (fallbackEl) fallbackEl.hidden = true;
      avatarEl.alt = displayName;
      avatarEl.onerror = () => {
        avatarEl.removeAttribute('src');
        avatarEl.hidden = true;
        if (fallbackEl) fallbackEl.hidden = false;
      };
      avatarEl.onload = () => {
        if (!avatarEl.naturalWidth) {
          avatarEl.onerror();
        } else {
          avatarEl.hidden = false;
          if (fallbackEl) fallbackEl.hidden = true;
        }
      };
      avatarEl.src = me.picture.trim();
    } else {
      if (avatarEl) {
        avatarEl.removeAttribute('src');
        avatarEl.hidden = true;
      }
      if (fallbackEl) fallbackEl.hidden = false;
    }

    if (pill) pill.hidden = false;
    window.dispatchEvent(new CustomEvent('together:me', { detail: me }));
  } catch (e) { /* offline: leave header as is */ }
})();

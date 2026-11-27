'use strict';

(function initLoginPage() {
  const byId = (id) => document.getElementById(id);

  const form = byId('login-form');
  const heading = byId('auth-heading');
  const subtitle = byId('auth-subtitle');
  const noticeEl = byId('auth-notice');
  const errorEl = byId('auth-error');
  const blockedBox = byId('setup-blocked-box');
  const setupCodeGroup = byId('setup-code-group');
  const setupCodeInput = byId('login-setup-code');
  const usernameInput = byId('login-username');
  const passwordInput = byId('login-password');
  const passwordHint = byId('password-hint');
  const toggleBtn = byId('toggle-password');
  const toggleText = byId('toggle-password-text');
  const submitBtn = byId('login-submit');

  let isSetupMode = false;
  let busy = false;

  if (typeof PinoyMotion !== 'undefined') {
    PinoyMotion.init();
    PinoyMotion.animateLoginEntrance();
  }

  function showError(msg) {
    if (!errorEl) return;
    errorEl.textContent = msg || '';
    errorEl.hidden = !msg;
    if (msg && typeof PinoyMotion !== 'undefined') {
      PinoyMotion.animateLoginError(errorEl);
    }
  }

  function clearFieldErrors() {
    [setupCodeInput, usernameInput, passwordInput].forEach((inp) => {
      if (inp) inp.removeAttribute('aria-invalid');
    });
    showError('');
  }

  function setLoading(loading) {
    busy = loading;
    if (!submitBtn) return;
    submitBtn.disabled = loading;
    submitBtn.setAttribute('aria-busy', loading ? 'true' : 'false');
    if (loading) {
      submitBtn.textContent = isSetupMode ? 'Creating Administrator…' : 'Signing in…';
    } else {
      submitBtn.classList.remove('is-success');
      submitBtn.textContent = isSetupMode ? 'Create Administrator' : 'Sign In';
    }
  }

  function configureMode(info) {
    if (info.authenticated) {
      window.location.replace('/');
      return;
    }

    isSetupMode = Boolean(info.setupRequired);

    if (isSetupMode && info.setupBlockedByProxy) {
      document.title = 'Initial Setup Required | Pinoyflux';
      heading.textContent = 'Initial setup required';
      subtitle.textContent = 'Administrator provisioning must be completed locally.';
      blockedBox.hidden = false;
      form.hidden = true;
      return;
    }

    blockedBox.hidden = true;
    form.hidden = false;

    if (isSetupMode) {
      document.title = 'Initial Setup | Pinoyflux';
      heading.textContent = 'Create administrator';
      subtitle.textContent =
        'No accounts exist yet. Authorize initial setup to create the primary administrator account.';
      setupCodeGroup.hidden = false;
      setupCodeInput.required = true;
      passwordInput.setAttribute('autocomplete', 'new-password');
      passwordInput.setAttribute('aria-describedby', 'password-hint');
      passwordHint.hidden = false;
      submitBtn.textContent = 'Create Administrator';
      setupCodeInput.focus();
    } else {
      document.title = 'Sign in | Pinoyflux';
      heading.textContent = 'Sign in';
      subtitle.textContent = 'Enter your credentials to access the monitoring console.';
      setupCodeGroup.hidden = true;
      setupCodeInput.required = false;
      passwordInput.setAttribute('autocomplete', 'current-password');
      passwordInput.removeAttribute('aria-describedby');
      passwordHint.hidden = true;
      submitBtn.textContent = 'Sign In';
      usernameInput.focus();
    }
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get('expired') === '1' && noticeEl) {
    noticeEl.textContent = 'Your session expired. Sign in again to continue.';
    noticeEl.hidden = false;
  } else if (params.get('signedout') === '1' && noticeEl) {
    noticeEl.textContent = 'You have been signed out.';
    noticeEl.hidden = false;
  }

  if (toggleBtn && passwordInput) {
    toggleBtn.addEventListener('click', () => {
      const showing = passwordInput.type === 'text';
      passwordInput.type = showing ? 'password' : 'text';
      toggleBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
      toggleBtn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      if (toggleText) toggleText.textContent = showing ? 'Show' : 'Hide';
      else toggleBtn.textContent = showing ? 'Show' : 'Hide';
    });
  }

  [setupCodeInput, usernameInput, passwordInput].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('input', () => {
      inp.removeAttribute('aria-invalid');
      if (!errorEl.hidden) showError('');
    });
  });

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      clearFieldErrors();
      if (noticeEl) noticeEl.hidden = true;

      const setupCode = setupCodeInput ? setupCodeInput.value.trim() : '';
      const username = usernameInput.value.trim();
      const password = passwordInput.value;

      if (isSetupMode && !setupCode) {
        setupCodeInput.setAttribute('aria-invalid', 'true');
        showError('Enter the setup authorization code shown in the local server console.');
        setupCodeInput.focus();
        return;
      }
      if (!username) {
        usernameInput.setAttribute('aria-invalid', 'true');
        showError('Enter your username.');
        usernameInput.focus();
        return;
      }
      if (!password || (isSetupMode && password.length < 8)) {
        passwordInput.setAttribute('aria-invalid', 'true');
        showError(
          isSetupMode
            ? 'Password must be at least 8 characters long.'
            : 'Enter your password.',
        );
        passwordInput.focus();
        return;
      }

      setLoading(true);
      try {
        if (isSetupMode) {
          await LiveSource.authSetup(username, password, setupCode);
        } else {
          await LiveSource.authLogin(username, password);
        }
        passwordInput.value = '';
        if (setupCodeInput) setupCodeInput.value = '';
        if (submitBtn) {
          submitBtn.classList.add('is-success');
          submitBtn.textContent = 'Authenticated — Opening Console…';
        }
        if (typeof PinoyMotion !== 'undefined') {
          await PinoyMotion.animateLoginSuccess();
        }
        window.location.replace('/');
      } catch (err) {
        setLoading(false);
        showError(err.message || 'Authentication failed.');
        if (isSetupMode && err.status === 403 && setupCodeInput) {
          setupCodeInput.setAttribute('aria-invalid', 'true');
          setupCodeInput.focus();
        } else {
          passwordInput.setAttribute('aria-invalid', 'true');
          passwordInput.focus();
          passwordInput.select();
        }
      }
    });
  }

  LiveSource.authMe()
    .then(configureMode)
    .catch(() => {
      showError('Unable to reach the Pinoyflux server. Confirm the local service is running.');
    });
})();

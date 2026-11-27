'use strict';

// Pinoyflux Fluid Motion & Iconography Controller
// Uses locally bundled Motion Free (window.Motion) & Lucide Icons (window.lucide),
// strictly respecting prefers-reduced-motion and WCAG 2.2.2 / top-layer standards.

const PinoyMotion = (() => {
  const prefersReducedMotion = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const hasMotion = () =>
    typeof window !== 'undefined' &&
    window.Motion &&
    typeof window.Motion.animate === 'function';

  let supportsDisplayTransition;
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (
      typeof window === 'undefined' ||
      !window.CSS?.supports?.('transition-behavior', 'allow-discrete') ||
      !document.body
    ) {
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return (
      typeof window !== 'undefined' &&
      Boolean(window.CSS?.supports?.('overlay', 'auto')) &&
      canTransitionDisplay()
    );
  }

  async function closeTopLayerDialog(dialog, returnValue = '') {
    if (!dialog || !dialog.open) return;
    if (!supportsTopLayerExit() && !prefersReducedMotion()) {
      dialog.setAttribute('data-closing', '');
      const animations = typeof dialog.getAnimations === 'function'
        ? dialog.getAnimations({ subtree: true })
        : [];
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 320)),
        ]);
      }
      if (!dialog.hasAttribute('data-closing')) return;
      dialog.removeAttribute('data-closing');
    }
    dialog.close(returnValue);
  }

  function refreshIcons() {
    if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  let navPillInitialized = false;
  function moveNavPill(activeLink) {
    const nav = document.querySelector('.side-nav');
    const pill = document.getElementById('nav-active-pill');
    if (!nav || !pill || !activeLink) return;

    const top = activeLink.offsetTop;
    const height = activeLink.offsetHeight;
    if (height <= 0) return;

    nav.classList.add('has-pill');
    pill.classList.add('is-ready');

    if (!navPillInitialized || prefersReducedMotion() || !hasMotion()) {
      pill.style.transform = `translateY(${top}px)`;
      pill.style.height = `${height}px`;
      navPillInitialized = true;
      return;
    }

    window.Motion.animate(
      pill,
      { transform: `translateY(${top}px)`, height: `${height}px` },
      { type: 'spring', stiffness: 460, damping: 36, mass: 0.75 },
    );
  }

  function animatePageEnter(pageEl) {
    if (!pageEl || prefersReducedMotion() || !hasMotion()) return;
    const targets = [...pageEl.children].filter((el) => !el.hidden);
    if (!targets.length) return;
    window.Motion.animate(
      targets,
      { opacity: [0, 1], transform: ['translateY(8px)', 'translateY(0px)'] },
      {
        duration: 0.28,
        delay: typeof window.Motion.stagger === 'function' ? window.Motion.stagger(0.035) : 0,
        ease: [0.22, 1, 0.36, 1],
      },
    );
  }

  function animateLoginEntrance() {
    const card = document.querySelector('.auth-card');
    if (!card || prefersReducedMotion() || !hasMotion()) return;
    window.Motion.animate(
      card,
      { opacity: [0, 1], transform: ['translateY(14px) scale(0.985)', 'translateY(0px) scale(1)'] },
      { type: 'spring', stiffness: 320, damping: 28, mass: 0.85 },
    );
  }

  function animateLoginError(el) {
    if (!el || prefersReducedMotion() || !hasMotion()) return;
    window.Motion.animate(
      el,
      { transform: ['translateX(0px)', 'translateX(-6px)', 'translateX(5px)', 'translateX(-3px)', 'translateX(0px)'] },
      { duration: 0.32, ease: 'easeOut' },
    );
  }

  async function animateLoginSuccess() {
    const card = document.querySelector('.auth-card');
    if (!card || prefersReducedMotion() || !hasMotion()) return;
    try {
      const anim = window.Motion.animate(
        card,
        { opacity: [1, 0], transform: ['scale(1)', 'scale(0.975) translateY(-6px)'] },
        { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
      );
      await anim.finished;
    } catch {
      // navigate immediately on error
    }
  }

  // Event-driven brief pulse when a new sensor reading arrives (<= 500ms, never loops > 5s)
  function pulseTelemetryDot() {
    const dot = document.getElementById('status-dot');
    if (!dot || prefersReducedMotion() || !hasMotion()) return;
    window.Motion.animate(
      dot,
      { transform: ['scale(1)', 'scale(1.45)', 'scale(1)'] },
      { duration: 0.42, ease: [0.22, 1, 0.36, 1] },
    );
  }

  function bindTactileButtons() {
    if (prefersReducedMotion() || !hasMotion()) return;
    if (typeof window.Motion.press === 'function') {
      window.Motion.press('button:not(:disabled)', (element) => {
        if (element.disabled) return;
        window.Motion.animate(element, { transform: 'scale(0.975)' }, { type: 'spring', stiffness: 600, damping: 32 });
        return () => {
          window.Motion.animate(element, { transform: 'scale(1)' }, { type: 'spring', stiffness: 520, damping: 28 });
        };
      });
    }
  }

  function init() {
    refreshIcons();
    bindTactileButtons();
  }

  return {
    prefersReducedMotion,
    refreshIcons,
    moveNavPill,
    animatePageEnter,
    animateLoginEntrance,
    animateLoginError,
    animateLoginSuccess,
    pulseTelemetryDot,
    closeTopLayerDialog,
    init,
  };
})();

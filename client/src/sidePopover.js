import { ref, watch, nextTick, onBeforeUnmount } from 'vue';

// Edit popover for a right-rail panel. It opens from the panel's top-right
// corner and grows left/down over the main column. Closes on Escape, on the
// Done button, or on a pointer press outside the panel. Its height is capped to
// the viewport so long forms scroll inside it rather than off the sticky rail.
export function useSidePopover() {
  const open = ref(false);
  const root = ref(null); // the panel: positioning anchor + outside-click boundary
  const trigger = ref(null); // Edit button; focus returns here on close
  const popover = ref(null);
  const maxHeight = ref('');

  const GAP = 16; // px kept free below the popover

  let frame = 0;
  function measure() {
    frame = 0;
    if (!root.value) return;
    const top = root.value.getBoundingClientRect().top;
    maxHeight.value = `${Math.max(240, window.innerHeight - top - GAP)}px`;
  }
  function scheduleMeasure() {
    if (!frame) frame = requestAnimationFrame(measure);
  }

  function close({ restoreFocus = true } = {}) {
    if (!open.value) return;
    open.value = false;
    if (restoreFocus) trigger.value?.focus();
  }

  function toggle() {
    if (open.value) close();
    else open.value = true;
  }

  function onPointerDown(e) {
    if (root.value && !root.value.contains(e.target)) close({ restoreFocus: false });
  }
  function onKeyDown(e) {
    // Escape during IME composition cancels the composition, not the popover.
    if (e.key === 'Escape' && !e.isComposing) close();
  }

  function bind() {
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('scroll', scheduleMeasure, { passive: true });
  }
  function unbind() {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', scheduleMeasure);
    window.removeEventListener('scroll', scheduleMeasure);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }

  watch(open, async (isOpen) => {
    if (!isOpen) {
      unbind();
      return;
    }
    bind();
    measure();
    await nextTick();
    popover.value?.focus({ preventScroll: true });
  });

  onBeforeUnmount(unbind);

  return { open, root, trigger, popover, maxHeight, toggle, close };
}

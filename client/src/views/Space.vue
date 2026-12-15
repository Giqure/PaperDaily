<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { auth } from '../store.js';
import { papersApi } from '../api.js';
import KeywordManager from '../components/KeywordManager.vue';
import PaperCard from '../components/PaperCard.vue';
import PushSettings from '../components/PushSettings.vue';
import { scopeLabel } from '../scopeLabel.js';
import { intlLocale } from '../i18n/index.js';

const { t, locale } = useI18n();

const router = useRouter();
const loggingOut = ref(false);

const tab = ref('daily'); // 'daily' | 'all' | 'saved'
const daily = ref([]);
const all = ref([]);
const saved = ref([]);
const dailyScopes = ref([]);
const loadingDaily = ref(false);
const loadingAll = ref(false);
const loadingSaved = ref(false);
const error = ref('');

// Infinite scroll for the archive. The server pages by whole digest dates;
// allNext is the cursor for the next (older) page, null once the last page is in.
const allNext = ref(null);
const loadingMore = ref(false);
const moreError = ref('');
const allSentinel = ref(null);
let allGen = 0; // bumped on a fresh first-page load so stale page results are dropped
// The first page uses the server default (3 dates); each scroll load adds one.
const MORE_DAYS = 1;
// Archive scope filter, toggled in the sidebar: followed scope ids (any-of);
// empty shows every followed scope.
const allScopeIds = ref([]);
let moreObserver = null;

// Scrollspy: the scope section currently nearest the top of the viewport.
const activeScope = ref('');
let observer = null;

// Group the daily feed by scope, in the order the user follows them. A paper is
// listed once, under the first followed scope it belongs to, so multi-scope
// papers don't duplicate across sections. Papers that match none of the named
// scopes (shouldn't normally happen) fall into a trailing "Other" group.
// dailyScopes holds scope refs ({ name, nameEn, nameZh }); `name` is the
// canonical grouping/scrollspy key, matched against each paper's scope names.
const dailyGroups = computed(() => {
  const groups = [];
  const placed = new Set();
  for (const ref of dailyScopes.value) {
    const name = ref.name;
    const papers = daily.value.filter(
      (p) => !placed.has(p.id) && (p.scopes || []).includes(name)
    );
    papers.forEach((p) => placed.add(p.id));
    groups.push({ name, papers });
  }
  const rest = daily.value.filter((p) => !placed.has(p.id));
  if (rest.length) groups.push({ name: OTHER_GROUP, papers: rest });
  return groups;
});

// Canonical scope name -> ref, so a feed group (keyed by canonical name) can
// resolve its localized display label.
const scopeRefByName = computed(() => {
  const map = new Map();
  for (const ref of dailyScopes.value) map.set(ref.name, ref);
  return map;
});

// Scope names that actually have papers today — used to dim empty nav entries.
const scopesWithPapers = computed(
  () => new Set(dailyGroups.value.filter((g) => g.papers.length).map((g) => g.name))
);

// Group the full archive by digest date, newest first. The server already
// orders by date DESC then rank, so a single pass preserves both orderings.
const allGroups = computed(() => {
  const groups = [];
  let current = null;
  for (const p of all.value) {
    const date = p.digestDate || 'Undated';
    if (!current || current.date !== date) {
      current = { date, papers: [] };
      groups.push(current);
    }
    current.papers.push(p);
  }
  return groups;
});

// Render a digest date as a friendly label, falling back to the raw string.
function formatDate(date) {
  if (!date || date === 'Undated') return t('space.undated');
  const d = new Date(`${date}T00:00:00`);
  if (Number.isNaN(d.getTime())) return date;
  return d.toLocaleDateString(intlLocale(locale.value), {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

// The daily feed groups papers under their scope; papers matching no named scope
// fall into a trailing group keyed by this sentinel, displayed via i18n.
const OTHER_GROUP = 'Other';
function groupLabel(name) {
  if (name === OTHER_GROUP) return t('space.otherGroup');
  const ref = scopeRefByName.value.get(name);
  return ref ? scopeLabel(ref, locale.value) : name;
}

// Resolve a canonical scope name to its localized badge label (All-papers tab).
// Falls back to the canonical name for any scope not in the current map.
function scopeBadgeLabel(name) {
  const ref = scopeRefByName.value.get(name);
  return ref ? scopeLabel(ref, locale.value) : name;
}

async function loadDaily() {
  loadingDaily.value = true;
  error.value = '';
  try {
    const res = await papersApi.daily();
    daily.value = res.papers;
    dailyScopes.value = res.scopes;
  } catch (err) {
    error.value = err.message;
  } finally {
    loadingDaily.value = false;
  }
}

async function loadSaved() {
  loadingSaved.value = true;
  error.value = '';
  try {
    const res = await papersApi.saved();
    saved.value = res.papers;
  } catch (err) {
    error.value = err.message;
  } finally {
    loadingSaved.value = false;
  }
}

async function loadAll() {
  const gen = ++allGen;
  loadingAll.value = true;
  error.value = '';
  moreError.value = '';
  try {
    const res = await papersApi.all({ scopeIds: allScopeIds.value });
    if (gen !== allGen) return;
    all.value = res.papers;
    allNext.value = res.nextBefore ?? null;
  } catch (err) {
    if (gen === allGen) error.value = err.message;
  } finally {
    if (gen === allGen) {
      loadingAll.value = false;
      // The sentinel stays mounted across a refresh, so re-observe to pick up
      // a new list too short to fill the viewport.
      await nextTick();
      observeSentinel();
    }
  }
}

// Append the next older page. Triggered by the sentinel below the list; stops
// on error until the user retries, so a failing request isn't hammered.
async function loadMoreAll() {
  if (tab.value !== 'all' || loadingAll.value || loadingMore.value) return;
  if (allNext.value === null || moreError.value) return;
  const gen = allGen;
  loadingMore.value = true;
  try {
    const res = await papersApi.all({
      before: allNext.value,
      days: MORE_DAYS,
      scopeIds: allScopeIds.value,
    });
    if (gen !== allGen) return;
    all.value = all.value.concat(res.papers);
    allNext.value = res.nextBefore ?? null;
  } catch (err) {
    if (gen === allGen) moreError.value = err.message;
  } finally {
    loadingMore.value = false;
    // Re-observing fires a fresh callback, so a page too short to push the
    // sentinel off-screen immediately loads the next one.
    await nextTick();
    observeSentinel();
  }
}

// Sidebar filter for the archive (the full new selection). Any change starts
// over from the newest page. The current list stays on screen (dimmed) until
// the new one arrives, and the scroll position is left alone, so the page
// doesn't collapse to a loading line or jump to the top.
function filterAll(scopeIds) {
  const same =
    scopeIds.length === allScopeIds.value.length &&
    scopeIds.every((id) => allScopeIds.value.includes(id));
  if (same) return;
  allScopeIds.value = scopeIds;
  loadAll();
}

// Follow/unfollow/author in the sidebar: refresh the daily feed, and the archive
// if it has been opened, so both reflect the new subscriptions.
function onScopesChanged() {
  loadDaily();
  if (all.value.length || allScopeIds.value.length) loadAll();
}

function retryMoreAll() {
  moreError.value = '';
  loadMoreAll();
}

// Watch the sentinel at the end of the archive list; start loading when it
// comes within ~2400px of the viewport bottom.
function observeSentinel() {
  moreObserver?.disconnect();
  moreObserver = null;
  if (!allSentinel.value) return;
  moreObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) loadMoreAll();
    },
    { rootMargin: '0px 0px 2400px 0px' }
  );
  moreObserver.observe(allSentinel.value);
}

watch(allSentinel, observeSentinel);

async function save(paper) {
  try {
    await papersApi.setState(paper.id, 'saved');
    paper.state = 'saved'; // optimistic
  } catch (err) {
    error.value = err.message;
  }
}

async function dismiss(paper) {
  // Record the dismissal but keep the card in place; it just reflects the new
  // state. It'll be gone on the next daily load.
  const prev = paper.state;
  paper.state = paper.state === 'dismissed' ? null : 'dismissed'; // optimistic, toggleable
  try {
    await papersApi.setState(paper.id, paper.state);
  } catch (err) {
    paper.state = prev; // revert on failure
    error.value = err.message;
  }
}

async function unsave(paper) {
  // Record the removal but keep the card visible; it just reflects that it's no
  // longer saved. It'll be gone on the next saved load.
  const prev = paper.state;
  paper.state = null; // optimistic
  try {
    await papersApi.setState(paper.id, null);
  } catch (err) {
    paper.state = prev; // revert on failure
    error.value = err.message;
  }
}

function switchTab(next) {
  tab.value = next;
  if (next === 'all' && !all.value.length) loadAll();
  if (next === 'saved' && !saved.value.length) loadSaved();
}

async function logout() {
  loggingOut.value = true;
  try {
    await auth.logout();
    router.replace('/');
  } finally {
    loggingOut.value = false;
  }
}

// Smooth-scroll the main column to a scope's section (sidebar nav click).
function scrollToScope(name) {
  const el = document.querySelector(`[data-scope-section="${CSS.escape(name)}"]`);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// (Re)build the scrollspy: highlight whichever section's heading is closest to
// the top band of the viewport. Rebuilt whenever the grouped sections change.
function setupObserver() {
  if (observer) observer.disconnect();
  if (tab.value !== 'daily') return;
  const sections = Array.from(document.querySelectorAll('[data-scope-section]'));
  if (!sections.length) return;
  if (!activeScope.value) activeScope.value = sections[0].dataset.scopeSection;

  observer = new IntersectionObserver(
    (entries) => {
      // Pick the entry intersecting the top band, preferring the highest one.
      const visible = entries
        .filter((e) => e.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (visible.length) {
        activeScope.value = visible[0].target.dataset.scopeSection;
      }
    },
    // Top band: a section is "active" while its heading sits in the upper
    // quarter of the viewport.
    { rootMargin: '0px 0px -75% 0px', threshold: 0 }
  );
  sections.forEach((s) => observer.observe(s));
}

watch([dailyGroups, tab], async () => {
  await nextTick();
  setupObserver();
});

onMounted(async () => {
  await loadDaily();
  await nextTick();
  setupObserver();
});

onBeforeUnmount(() => {
  observer?.disconnect();
  moreObserver?.disconnect();
});
</script>

<template>
  <div class="space">
    <header class="space-head">
      <div>
        <h1>{{ t('space.title') }}</h1>
        <p class="who">{{ auth.state.user.name || auth.state.user.email }}</p>
      </div>
      <div class="space-head-actions">
        <button class="ghost" :disabled="loggingOut" @click="logout">
          {{ loggingOut ? t('space.loggingOut') : t('space.logOut') }}
        </button>
      </div>
    </header>

    <div class="space-layout">
      <!-- Main column: the daily / saved papers -->
      <section class="panel">
        <div class="tabs">
          <button :class="{ active: tab === 'daily' }" @click="switchTab('daily')">
            {{ t('space.tabDaily') }}
          </button>
          <button :class="{ active: tab === 'all' }" @click="switchTab('all')">
            {{ t('space.tabAll') }}
          </button>
          <button :class="{ active: tab === 'saved' }" @click="switchTab('saved')">
            {{ t('space.tabSaved') }}
          </button>
        </div>

        <p v-if="error" class="error">{{ error }}</p>

        <!-- Daily -->
        <div v-show="tab === 'daily'">
          <div v-if="loadingDaily" class="muted">{{ t('space.loadingPapers') }}</div>
          <template v-else>
            <p v-if="!dailyScopes.length" class="muted">
              {{ t('space.noScopesDaily') }}
            </p>
            <p v-else-if="!daily.length" class="muted">
              {{ t('space.noPapersToday') }}
            </p>
            <template v-else>
              <section
                v-for="group in dailyGroups"
                v-show="group.papers.length"
                :key="group.name"
                :data-scope-section="group.name"
                class="scope-section"
              >
                <h2 class="scope-section-head">{{ groupLabel(group.name) }}</h2>
                <div class="paper-list">
                  <PaperCard
                    v-for="p in group.papers"
                    :key="p.id"
                    :paper="p"
                    context="daily"
                    @save="save(p)"
                    @dismiss="dismiss(p)"
                  />
                </div>
              </section>
            </template>
          </template>
        </div>

        <!-- All papers (full archive, grouped by digest date) -->
        <div
          v-show="tab === 'all'"
          class="all-list"
          :class="{ refreshing: loadingAll && all.length > 0 }"
          :aria-busy="loadingAll ? 'true' : undefined"
        >
          <div v-if="loadingAll && !all.length" class="muted">{{ t('space.loadingPapers') }}</div>
          <template v-else>
            <p v-if="!dailyScopes.length" class="muted">
              {{ t('space.noScopesAll') }}
            </p>
            <p v-else-if="!all.length" class="muted">
              {{ allScopeIds.length ? t('space.noPapersScope') : t('space.noPapersAll') }}
            </p>
            <template v-else>
              <section
                v-for="group in allGroups"
                :key="group.date"
                class="scope-section"
              >
                <h2 class="scope-section-head">{{ formatDate(group.date) }}</h2>
                <div class="paper-list">
                  <PaperCard
                    v-for="p in group.papers"
                    :key="`${group.date}:${p.id}`"
                    :paper="p"
                    context="daily"
                    :show-scopes="true"
                    :label-scope="scopeBadgeLabel"
                    @save="save(p)"
                    @dismiss="dismiss(p)"
                  />
                </div>
              </section>
              <div ref="allSentinel" class="muted list-footer">
                <template v-if="moreError">
                  {{ t('space.loadMoreFailed', { error: moreError }) }}
                  <button class="ghost" @click="retryMoreAll">{{ t('space.retry') }}</button>
                </template>
                <template v-else-if="loadingMore">{{ t('space.loadingMore') }}</template>
                <template v-else-if="allNext === null">{{ t('space.noMoreAll') }}</template>
              </div>
            </template>
          </template>
        </div>

        <!-- Saved -->
        <div v-show="tab === 'saved'">
          <div v-if="loadingSaved" class="muted">{{ t('space.loading') }}</div>
          <template v-else>
            <p v-if="!saved.length" class="muted">{{ t('space.noSaved') }}</p>
            <div v-else class="paper-list">
              <PaperCard
                v-for="p in saved"
                :key="p.id"
                :paper="p"
                context="saved"
                @unsave="unsave(p)"
              />
            </div>
          </template>
        </div>
      </section>

      <!-- Right rail: scope subscriptions + scrollspy nav + push settings -->
      <aside class="space-side">
        <KeywordManager
          :active-scope="activeScope"
          :scopes-with-papers="scopesWithPapers"
          :nav-enabled="tab === 'daily'"
          :filter-enabled="tab === 'all'"
          :filter-scope-ids="allScopeIds"
          @changed="onScopesChanged"
          @navigate="scrollToScope"
          @filter="filterAll"
        />
        <PushSettings />
      </aside>
    </div>
  </div>
</template>

<style scoped>
.space-head-actions {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

/* While a filter change reloads the archive, the previous list stays in place
   and dims. The delay keeps fast responses from flickering. */
.all-list {
  transition: opacity 0.2s ease;
}

.all-list.refreshing {
  opacity: 0.45;
  transition-delay: 0.12s;
}

@media (prefers-reduced-motion: reduce) {
  .all-list,
  .all-list.refreshing {
    transition: none;
  }
}

.list-footer {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 0.75rem;
  min-height: 2.5rem;
  padding: 1rem 0;
}
</style>

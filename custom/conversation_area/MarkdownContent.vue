<template>
  <div ref="el" class="af-md [clip-path:inset(0_-1rem)]" />
</template>

<script setup lang="ts">
// the Vue binding of the framework-free markdown view
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { createMarkdownView, type MarkdownView } from '../markdown/renderMarkdown';
import { useAgentStore } from '../composables/useAgentStore';

const props = defineProps<{
  content: string;
  // false while the message streams: the syntax it left open is closed for display
  final: boolean;
}>();

const { t } = useI18n();
const agentStore = useAgentStore();
const router = useRouter();
const el = ref<HTMLElement>();
let view: MarkdownView;

// The agent writes links without the base URL of the panel. A new tab opens the address as it is, so it needs the base.
function toPanelHref(href: string): string {
  const { base } = router.options.history;
  const isRootPath = href.startsWith('/') && !href.startsWith('//');
  // a path which is no page of the panel, like a file, keeps its address
  if (!isRootPath || `${href}/`.startsWith(`${base}/`) || 'pathMatch' in router.resolve(href).params) {
    return href;
  }
  return `${base}${href}`;
}

onMounted(() => {
  view = createMarkdownView(el.value!, { copy: t('Copy'), copied: t('Copied') }, agentStore.confirmExternalLink, toPanelHref);
  view.update(props.content, props.final);
});

watch(() => [props.content, props.final] as const, ([content, final]) => view.update(content, final));

onBeforeUnmount(() => view.destroy());
</script>

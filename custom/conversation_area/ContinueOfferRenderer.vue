<template>
  <div
    v-if="!dismissed"
    class="af-agent-continue-offer mx-4 my-2 max-w-[min(34rem,calc(100%-2rem))] z-20 rounded-lg border p-3.5
      border-lightWarningBorder bg-lightWarningSoft dark:border-darkWarningBorder dark:bg-darkWarningSoft"
  >
    <div class="flex items-start gap-2.5">
      <IconHourglass class="mt-0.5 h-4 w-4 shrink-0 text-lightWarning dark:text-darkWarning" />
      <div class="min-w-0 flex-1">
        <h3 class="text-sm font-semibold leading-5 text-lightCardTitle dark:text-darkCardTitle">{{ $t('The agent paused') }}</h3>
        <p class="text-[0.8125rem] leading-5 text-lightCardDescription dark:text-darkCardDescription">
          {{ $t('This task did not fit into one reply. Continue to let the agent do the rest.') }}
        </p>
      </div>
    </div>
    <div class="mt-3 flex flex-wrap gap-2">
      <Button size="sm" type="button" @click="agentStore.sendMessage($t('Continue'))">
        <IconPlay class="h-4 w-4" />
        {{ $t('Continue') }}
      </Button>
      <Button variant="secondary" size="sm" type="button" @click="dismiss">
        {{ $t('Cancel') }}
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useAgentStore } from '../composables/useAgentStore';
import { DISMISSED_OFFER_KEY } from '../composables/agentStore/constants';
import { Button } from '@/afcl';
import { IconHourglass, IconPlay } from '@iconify-prerendered/vue-lucide';

const agentStore = useAgentStore();
// a voice message has no turn id until the chat is loaded again
const turnId = [...agentStore.getCurrentChat()?.messages ?? []].reverse().find((m: any) => m.role === 'user')?.metadata?.turnId;
// The agent is already idle when this card shows, so cancel only hides the card: nothing to stop.
const dismissed = ref(Boolean(turnId && sessionStorage.getItem(DISMISSED_OFFER_KEY + turnId)));

function dismiss() {
  dismissed.value = true;
  // the card comes back with the stored chat, also after a reload of the page
  if (turnId) sessionStorage.setItem(DISMISSED_OFFER_KEY + turnId, '1');
}
</script>

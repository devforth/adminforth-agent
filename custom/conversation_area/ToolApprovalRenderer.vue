<template>
  <div
    class="af-agent-approval mx-4 my-2 max-w-[min(34rem,calc(100%-2rem))] z-20 rounded-lg border p-3.5"
    :class="isAwaitingDecision
      ? 'border-warning-border bg-warning-soft'
      : 'border-border bg-surface'"
  >
    <div class="flex items-start gap-2.5">
      <IconShieldAlert
        class="mt-0.5 h-4 w-4 shrink-0"
        :class="isAwaitingDecision ? 'text-warning' : 'text-text-muted'"
      />
      <div class="min-w-0 flex-1">
        <h3 class="text-sm font-semibold leading-5 text-text">{{ $t('Approval needed') }}</h3>
        <p class="text-[0.8125rem] leading-5 text-text-muted">
          {{ $t('Review what the agent is about to do before continuing.') }}
        </p>
      </div>
    </div>
    <ul
      class="mt-3 divide-y rounded-default border text-[0.8125rem] leading-5
        divide-border border-border bg-surface text-text-secondary"
    >
      <li
        v-for="(approval, approvalIndex) in data.approvals"
        :key="approvalIndex"
        class="px-3 py-2.5"
      >
        <p class="font-medium wrap-anywhere">{{ approval.summary }}</p>
        <dl
          v-if="approval.fields.length"
          class="mt-2 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5"
        >
          <template v-for="(field, fieldIndex) in approval.fields" :key="fieldIndex">
            <dt class="text-text-muted wrap-anywhere">{{ field.label }}</dt>
            <dd class="flex min-w-0 flex-wrap items-center gap-1.5">
              <template v-if="field.from !== undefined && field.from !== field.to">
                <span
                  class="min-w-0 rounded px-1.5 line-through wrap-anywhere
                    bg-danger-soft text-danger decoration-danger/50"
                >
                  {{ field.from }}
                </span>
                <IconArrowRight class="h-3.5 w-3.5 shrink-0 text-text-muted" />
                <span
                  class="min-w-0 rounded px-1.5 font-medium wrap-anywhere
                    bg-success-soft text-success"
                >
                  {{ field.to }}
                </span>
              </template>
              <span v-else class="min-w-0 font-medium wrap-anywhere">{{ field.to }}</span>
            </dd>
          </template>
        </dl>
      </li>
    </ul>
    <div class="mt-3 flex flex-wrap gap-2">
      <template v-if="data.status === 'pending'">
        <Button size="sm" type="button" @click="submit('approve')">
          <IconCheck class="h-4 w-4" />
          {{ $t('Approve') }}
        </Button>
        <Button variant="secondary" size="sm" type="button" @click="submit('reject')">
          {{ $t('Reject') }}
        </Button>
      </template>
      <span
        v-else
        class="inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-xs font-medium"
        :class="STATUS_BADGE_CLASSES[data.status]"
      >
        <Spinner v-if="data.status === 'processing'" class="h-3.5 w-3.5" />
        <IconCheck v-else-if="data.status === 'approved'" class="h-3.5 w-3.5" />
        <IconX v-else class="h-3.5 w-3.5" />
        {{ data.status === 'processing' ? $t('Processing') : data.status === 'approved' ? $t('Approved') : $t('Rejected') }}
      </span>
    </div>
    <p
      v-if="data.error"
      class="mt-3 text-sm leading-5 text-danger"
    >
      {{ data.error }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { IPartData } from '../types';
import { useAgentStore } from '../composables/useAgentStore';
import { Button, Spinner } from '@/afcl';
import { IconArrowRight, IconCheck, IconShieldAlert, IconX } from '@iconify-prerendered/vue-lucide';

const props = defineProps<{
  data: IPartData;
}>();

const STATUS_BADGE_CLASSES: Record<string, string> = {
  processing: 'border-transparent bg-surface-hover text-text-muted',
  approved: 'border-success-border bg-success-soft text-success',
  rejected: 'border-danger-border bg-danger-soft text-danger',
};

const agentStore = useAgentStore();

const isAwaitingDecision = computed(() => props.data.status === 'pending' || props.data.status === 'processing');

function submit(decision: 'approve' | 'reject') {
  if (!props.data.sessionId || props.data.status !== 'pending') {
    return;
  }

  agentStore.submitToolApproval(props.data.sessionId, decision);
}
</script>

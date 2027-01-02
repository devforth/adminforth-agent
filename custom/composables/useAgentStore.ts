import { defineStore } from 'pinia';
import { IAgentSession, IApprovalDescription, IAttachmentRef, IComposerAttachment, ISessionsListItem } from '../types';
import { ref, nextTick, computed, watch, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { useAdminforth } from '@/adminforth';
import { useCoreStore } from '@/stores/core';
import { useAgentTransitions } from './useAgentTransitions';
import { useWindowSize } from '@vueuse/core';
import { remToPx, pxToRem, getErrorMessage, t } from '../utils';
import { resolveInternalRoute } from '../internalRoute';
import {
  type AgentMode,
  DEFAULT_CHAT_WIDTH,
  MAX_WIDTH,
  MIN_WIDTH,
  RESERVED_SYSTEM_MESSAGE_CONTENT,
  PRE_SESSION_ID
} from './agentStore/constants';
import { createAgentChatManager } from './agentStore/useAgentChat';
import { createAgentPlaceholderController } from './agentStore/useAgentPlaceholder';
import { createAgentSessionManager } from './agentStore/useAgentSessions';
import { createAgentSteerQueue } from './agentStore/useAgentSteerQueue';
import { createAgentAttachments } from './agentStore/useAgentAttachments';
import { STEER_PERSIST_PREFIX } from './agentStore/constants';

export const useAgentStore = defineStore('agent', () => {
  const agentTransitions = useAgentTransitions();

  const activeSessionId = ref<string | null>(null);
  const currentSession = ref<IAgentSession | null>(null);
  const sessionList = ref<ISessionsListItem[]>([]);
  const sessions = ref<Record<string, IAgentSession>>({});
  const adminforth = useAdminforth();
  const isChatOpen = ref(false);
  const isSessionHistoryOpen = ref(false);
  const router = useRouter();
  const textInput = ref<HTMLTextAreaElement | null>(null);
  const userMessageInput = ref();
  const trimmedUserMessage = computed(() => userMessageInput.value ? userMessageInput.value.trim() : '');
  // Message-edit state. `editingEnabled` mirrors the server capability (checkpointer +
  // turn checkpoints). While a message is being edited its id/turnId are held here and
  // the user's in-progress input is stashed in `savedUserInput` so it can be restored.
  const editingEnabled = ref(false);
  const editingMessageId = ref<string | null>(null);
  const editingMessageTurnId = ref<string | null>(null);
  const savedUserInput = ref('');
  const savedAttachments = ref<IComposerAttachment[]>([]);
  const isEditingMessage = computed(() => editingMessageId.value !== null);
  const lastMessage = ref('');
  const lastAttachments = ref<IAttachmentRef[]>([]);
  const composerAttachments = createAgentAttachments({ alert: adminforth.alert });
  const hasAttachments = computed(() => composerAttachments.attachments.value.length > 0);
  const isTeleportedToBody = ref(false);
  const setIsTeleportedToBody = (isTeleported: boolean) => {
    isTeleportedToBody.value = isTeleported;
  }
  const coreStore = useCoreStore();
  const lastSessionId = ref<string | null>(null);
  const chatWidth = ref(DEFAULT_CHAT_WIDTH);
  const availableModes = ref<AgentMode[]>([]);
  const activeModeName = ref<string | null>(null);
  const { width: viewportWidth } = useWindowSize({
    type: 'visual',
    includeScrollbar: false,
  });
  const {
    currentChat,
    setCurrentChat,
    abortCurrentChatRequest,
    submitToolApproval: submitToolApprovalResponse,
    sendEditMessage,
    dropChat,
    dropAllChats,
  } = createAgentChatManager({
    lastMessage,
    lastAttachments,
    activeModeName,
    onOpenPage: openAgentPage,
    onToolApprovalRequest: addToolApprovalPart,
    // the server did not take the message, so it goes back to the input
    onUnauthorized: () => {
      userMessageInput.value ||= lastMessage.value;
    },
  });
  const {
    userMessagePlaceholder,
    placeholderMessages,
    hasTypedMessageInPageSession,
    fetchPlaceholderMessages,
    stopPlaceholderAnimation,
  } = createAgentPlaceholderController({
    userMessageInput,
  });

  function localStorageKey(key: string) {
    return `${coreStore.config.brandName || 'adminforth'}-${key}`;
  }
  function setLocalStorageItem(key: string, value: string) {
    window.localStorage.setItem(localStorageKey(key), value);
  }
  function getLocalStorageItem(key: string) {
    return window.localStorage.getItem(localStorageKey(key));
  }

  const isAudioChatMode = ref(false);

  const onBeforeChatCloseCallbacks: Array<() => Promise<void>> = [];
  function registerOnBeforeChatCloseCallback(hook: () => Promise<void>) {
    onBeforeChatCloseCallbacks.push(hook);
  }

  async function executeOnBeforeChatCloseCallbacks() {
    for(const hook of onBeforeChatCloseCallbacks) {
      try {
        await hook();
      } catch (error) {
        console.error('Error executing onBeforeChatClose callback:', error);
      }
    }
  }

  function setIsAudioChatMode(isAudioChat: boolean) {
    isAudioChatMode.value = isAudioChat;
  }

  function addToolApprovalPart(sessionId: string, approvals: IApprovalDescription[]) {
    const approvalPart = {
      type: 'data-tool-approval' as const,
      data: {
        sessionId,
        status: 'pending' as const,
        approvals,
      },
    };
    const lastChatMessage = currentChat.value?.lastMessage;

    if (lastChatMessage?.role === 'assistant') {
      lastChatMessage.parts.push(approvalPart);
      currentChat.value?.messages.splice(currentChat.value.messages.length - 1, 1, lastChatMessage);
      return;
    }

    currentChat.value?.messages.push({
      role: 'assistant',
      parts: [approvalPart],
    });
  }

  async function submitToolApproval(sessionId: string, interruptId: string, decision: 'approve' | 'reject') {
    const message = (currentChat.value?.messages ?? [])
      .findLast(candidate => candidate.role === 'assistant' && (candidate.parts ?? []).some((part: any) => {
        return part.type === 'data-tool-approval'
          && part.data?.sessionId === sessionId
          && part.data?.status === 'pending';
      }));
    const approvalPart = (message?.parts ?? []).find((part: any) => {
      return part.type === 'data-tool-approval'
        && part.data?.sessionId === sessionId
        && part.data?.status === 'pending';
    });

    if (approvalPart?.data) {
      approvalPart.data.status = 'processing';
      approvalPart.data.error = undefined;
    }

    try {
      await submitToolApprovalResponse(sessionId, interruptId, decision);

      if (currentSession.value?.sessionId === sessionId) {
        currentSession.value.pendingApprovals = [];
      }
      if (approvalPart?.data) {
        approvalPart.data.status = decision === 'approve' ? 'approved' : 'rejected';
      }
    } catch (error) {
      console.error('Error submitting tool approval', error);
      // The approved action may have run before the error, only the server knows what is still pending.
      if (await reloadSession(sessionId)) {
        adminforth.alert({ message: getErrorMessage(error), variant: 'danger' });
      } else if (approvalPart?.data) {
        approvalPart.data.status = 'pending';
        approvalPart.data.error = getErrorMessage(error);
      }
    }
  }

  watch(isAudioChatMode, (newVal: boolean) => {
    if (newVal) {
      addSystemMessage(RESERVED_SYSTEM_MESSAGE_CONTENT.START_AUDIO_CHAT);
    } else {
      addSystemMessage(RESERVED_SYSTEM_MESSAGE_CONTENT.END_AUDIO_CHAT);
    }
  });


  const isResponseInProgress = computed( () => {
    return currentChat.value?.status === 'streaming';
  });
  const hasPendingToolApproval = computed(() => (
    (currentChat.value?.messages ?? []).some((message: any) => (
      message.role === 'assistant'
      && (message.parts ?? []).some((part: any) => (
        part.type === 'data-tool-approval'
        && (part.data?.status === 'pending' || part.data?.status === 'processing')
      ))
    ))
  ));
  const isApprovalInProgress = computed(() => (
    (currentChat.value?.messages ?? []).some((message: any) => (
      (message.parts ?? []).some((part: any) => part.type === 'data-tool-approval' && part.data?.status === 'processing')
    ))
  ));
  const isMessageInputBlocked = computed(() => (
    isResponseInProgress.value || hasPendingToolApproval.value
  ));
  const blockCloseOfChat = ref(false);
  const {
    isSessionLoadFailed,
    sendMessage,
    isSending,
    refreshAttachmentUrls,
    reloadSession,
    createPreSession,
    setActiveSession,
    fetchSessionsList,
    renameSession,
    deleteSession,
    addDebugMessage,
    addSystemMessage,
    addAgentMessage,
    addUserMessage,
    addDataToolCallMessage,
    addContinueOffer,
    setCurrentChatStatus,
    updateLastAgentMessage
  } = createAgentSessionManager({
    activeSessionId,
    currentSession,
    sessionList,
    sessions,
    currentChat,
    trimmedUserMessage,
    isResponseInProgress,
    isMessageInputBlocked,
    userMessageInput,
    lastMessage,
    lastAttachments,
    composerAttachments,
    blockCloseOfChat,
    adminforth,
    setCurrentChat,
    dropChat,
    restorePendingToolApproval: addToolApprovalPart,
  });

  // "Turn active" = a request is in flight (submitted or streaming) or paused for HITL
  // approval. Messages submitted during this window are buffered rather than sent.
  const isTurnActive = computed(() => {
    const status = (currentChat.value as any)?.status;
    return status === 'submitted' || status === 'streaming' || hasPendingToolApproval.value;
  });

  // During an assistant text stream, a newly submitted steer cannot be consumed: the
  // steer middleware only runs before another model call. Keep it in the queue so it
  // becomes a normal follow-up when the current turn ends.
  const isFinalResponseStreaming = computed(() => {
    const chat = currentChat.value as any;
    const lastMessage = chat?.lastMessage;

    return chat?.status === 'streaming'
      && lastMessage?.role === 'assistant'
      && lastMessage.parts?.some((part: any) => part.type === 'text' && part.state === 'streaming');
  });

  const steerBuffer = createAgentSteerQueue({
    activeSessionId,
    currentChat,
    isFinalResponseStreaming,
    sendMessage,
  });

  // Submitting while a turn is active buffers the message (it shows up in the steer
  // queue, where the user can steer it or let it send); otherwise it sends right away.
  // The queue keeps text only, so a message with images waits for the turn to end.
  // images go with the text chat only, the voice chat has no composer to show them
  const canAttachImages = computed(() => Boolean(composerAttachments.config.value) && !isAudioChatMode.value);

  const canSubmitUserMessage = computed(() =>
    Boolean(trimmedUserMessage.value || hasAttachments.value)
    && !(isTurnActive.value && hasAttachments.value)
    && !composerAttachments.isUploading.value
    && !isSending.value
  );

  function submitUserMessage() {
    if (!canSubmitUserMessage.value) {
      return;
    }
    if (isTurnActive.value) {
      steerBuffer.enqueue(trimmedUserMessage.value);
      userMessageInput.value = '';
      return;
    }
    return sendMessage();
  }

  // When the active turn finishes, drain the next buffered message as a normal send
  // (one per turn, FIFO). Messages the user explicitly steered were already removed.
  watch(isTurnActive, (active: boolean, wasActive: boolean) => {
    if (wasActive && !active) {
      steerBuffer.flushNext();
    }
  });

  watch(() => viewportWidth.value, (newWidth) => {
    if (isFullScreen.value) {
      setChatWidth(newWidth, false);
    }
  })
  watch(isTeleportedToBody, (newVal: boolean) => {
    setLocalStorageItem('isTeleportedToBody', newVal ? 'true' : 'false');
    if (!isFullScreen.value) {
      setLocalStorageItem('isTeleportedToBodyBeforeFullScreen', newVal ? 'true' : 'false');
    }
  })
  watch(isChatOpen, (newVal: boolean) => {
    setLocalStorageItem('isChatOpen', newVal ? 'true' : 'false');
  })
  watch(chatWidth, (newVal: number) => {
    setLocalStorageItem('chatWidth', newVal.toString());
    if (!isFullScreen.value) {
      setLocalStorageItem('chatWidthBeforeFullScreen', newVal.toString());
    }
  })
  watch(activeSessionId, (newVal: string | null) => {
    // The edited message lives in the outgoing session's chat, so drop edit mode.
    if (editingMessageId.value !== null) {
      composerAttachments.discardNewFiles();
      exitEditMode();
    }
    if (newVal) {
      setLocalStorageItem('lastSessionId', newVal);
    }
  })
  // The same admin keeps the chats, e.g. when only the login has expired.
  let chatsOwnerPk = coreStore.adminUser?.pk;
  watch(() => coreStore.adminUser?.pk, (pk) => {
    if (pk === undefined) {
      return;
    }
    if (chatsOwnerPk !== undefined && pk !== chatsOwnerPk) {
      resetChats();
    }
    chatsOwnerPk = pk;
  }, { flush: 'sync' });
  function resetChats() {
    if (editingMessageId.value !== null) {
      composerAttachments.discardNewFiles();
      exitEditMode();
    }
    composerAttachments.discardNewFiles();
    composerAttachments.attachments.value = [];
    userMessageInput.value = '';
    placeholderMessages.value = [];
    hasTypedMessageInPageSession.value = false;
    steerBuffer.clear();
    dropAllChats();
    activeSessionId.value = null;
    currentSession.value = null;
    sessions.value = {};
    sessionList.value = [];
    window.localStorage.removeItem(localStorageKey('lastSessionId'));
  }
  onMounted(() => {
    const chatWidthBeforeFullScreen = parseInt(getLocalStorageItem('chatWidthBeforeFullScreen') || '0', 10);
    if (chatWidthBeforeFullScreen && (chatWidthBeforeFullScreen > MAX_WIDTH || chatWidthBeforeFullScreen < MIN_WIDTH)) {
      setChatWidth(remToPx(DEFAULT_CHAT_WIDTH));
    } else if (chatWidthBeforeFullScreen) {
      setChatWidth(remToPx(chatWidthBeforeFullScreen));
    } else {
      const savedChatWidth = parseInt(getLocalStorageItem('chatWidth') || '0', 10);
      if (savedChatWidth) {
        if (savedChatWidth > MAX_WIDTH || savedChatWidth < MIN_WIDTH) {
          setChatWidth(remToPx(DEFAULT_CHAT_WIDTH));
        } else {
          setChatWidth(remToPx(savedChatWidth));
        }
      }
    }
    if (!coreStore.isMobile) {
      const savedIsTeleportedToBody = getLocalStorageItem('isTeleportedToBody');
      const savedIsTeleportedToBodyBeforeFullScreen = getLocalStorageItem('isTeleportedToBodyBeforeFullScreen');
      let isTeleportedToBodyFromLocalStorage = true;
      if (savedIsTeleportedToBody !== null || savedIsTeleportedToBodyBeforeFullScreen !== null) {
        isTeleportedToBodyFromLocalStorage = savedIsTeleportedToBody === 'true' || savedIsTeleportedToBodyBeforeFullScreen === 'true';
      }
      const savedIsChatOpen = getLocalStorageItem('isChatOpen');

      setIsTeleportedToBody(isTeleportedToBodyFromLocalStorage);
      if (isTeleportedToBody.value) {
        isChatOpen.value = savedIsChatOpen === null ? true : savedIsChatOpen === 'true';
      }
    }
    lastSessionId.value = getLocalStorageItem('lastSessionId');
    if (lastSessionId.value && lastSessionId.value !== PRE_SESSION_ID) {
      setActiveSession(lastSessionId.value);
    }
    if (coreStore.isMobile) {
      setChatWidth(window.innerWidth);
    }
  })

  const isFullScreen = ref(false);
  let hideAppTimer: ReturnType<typeof setTimeout> | undefined;
  function setFullScreen(fullScreen: boolean) {
    clearTimeout(hideAppTimer);
    isFullScreen.value = fullScreen;
    const appElement = document.getElementById('app');

    if (fullScreen) {
      document.body.style.overflow = 'hidden';
      document.body.classList.add('bg-lightHtml', 'dark:bg-darkHtml');
      hideAppTimer = setTimeout(() => {
        appElement?.setAttribute('style', `opacity: 0; pointer-events: none;`);
      }, agentTransitions.TRANSITION_DURATION);
      setLocalStorageItem('chatWidthBeforeFullScreen', chatWidth.value.toString());
      setLocalStorageItem('isTeleportedToBodyBeforeFullScreen', isTeleportedToBody.value ? 'true' : 'false');
      setIsTeleportedToBody(false);
      useAgentTransitions().setChatSurfaceTransition(false);
      setChatWidth(window.innerWidth, false);
    } else {
      appElement?.setAttribute('style', `opacity: 100; pointer-events: all;`);
      document.body.style.overflow = '';
      const lastChatWidth = parseInt(getLocalStorageItem('chatWidthBeforeFullScreen') || DEFAULT_CHAT_WIDTH.toString(), 10);
      const isTeleportedBeforeFullScreen = getLocalStorageItem('isTeleportedToBodyBeforeFullScreen') === 'true';
      agentTransitions.setAppRootTransition(true);
      setIsTeleportedToBody(isTeleportedBeforeFullScreen);
      setChatWidth(remToPx(lastChatWidth), false);
      setTimeout(() => agentTransitions.setAppRootTransition(false), agentTransitions.TRANSITION_DURATION);
    }
  }

  //takes on input width in pixels, converts to rem and sets chat width
  function setChatWidth(width: number, blockTransition = true) {
    if (blockTransition) {
      agentTransitions.setAppRootTransition(true);
    }
    chatWidth.value = pxToRem(width);

  }

  function setAvailableModes(modes: AgentMode[], defaultModeName?: string | null) {
    availableModes.value = modes;
    activeModeName.value =
      modes.find((mode: AgentMode) => mode.name === activeModeName.value)?.name
      ?? defaultModeName
      ?? modes[0]?.name
      ?? null;
  }

  function setCurrentGenerationModeFromLocalStorage() {
    const activeModeNameFromLocalStorage = getLocalStorageItem('activeModeName');
    if (activeModeNameFromLocalStorage) {
      setActiveMode(activeModeNameFromLocalStorage);
    }
  }

  function setActiveMode(modeName: string) {
    if (!availableModes.value.some((mode: AgentMode) => mode.name === modeName)) {
      return;
    }
    setLocalStorageItem('activeModeName', modeName);
    activeModeName.value = modeName;
  }

  async function closeChat() {
    if (!isChatOpen.value) {
      return;
    }
    await executeOnBeforeChatCloseCallbacks();
    if(isFullScreen.value) {
      document.body.style.overflow = '';
    }
    if (blockCloseOfChat.value) {
      return;
    }
    isChatOpen.value = false;
    if (isFullScreen.value) {
      setFullScreen(false);
    }
    isSessionHistoryOpen.value = false;
  }

  // a link in an answer may be written by text planted in records, its URL can carry what the agent read
  async function confirmExternalLink(url: string) {
    blockCloseOfChat.value = true;
    const isConfirmed = await adminforth.confirm({
      title: t('Leave the admin panel?'),
      message: `${t('This link from the agent answer leads to another site. Open it only if you trust it:')} ${url}`,
      yes: t('Open'),
      no: t('Cancel'),
      dangerous: true,
    });
    blockCloseOfChat.value = false;
    return isConfirmed;
  }

  function openChat() {
    if (isFullScreen.value) {
      document.body.style.overflow = 'hidden';
    }
    if (coreStore.isMobile) {
      setFullScreen(true);
    }
    isChatOpen.value = true;
    nextTick(() => {
      focusTextInput();
    });
  }

  function focusTextInput() {
      textInput.value?.focus();
  }

  function setIsChatOpen(isOpen: boolean) {
    isOpen ? openChat() : closeChat();
  }

  function setSessionHistoryOpen(isOpen: boolean) {
    isSessionHistoryOpen.value = isOpen;
  }
  function regisrerTextInput(el: HTMLTextAreaElement | null) {
    textInput.value = el;
  }

  function abortCurrentChatRequestAndAddSystemMessage() {
    abortCurrentChatRequest();
    addSystemMessage(RESERVED_SYSTEM_MESSAGE_CONTENT.AGENT_RESPONSE_ABORTED);
  }

  function setEditingEnabled(enabled: boolean) {
    editingEnabled.value = enabled;
  }


  function getCompiledMessageTextWithSteeredParts(message: any): string {
    const currentTurnUserMessages = (currentChat.value?.messages ?? []).filter((msg: any) => msg.metadata?.turnId === message?.metadata?.turnId && msg.role === 'user');
    let messageToCompile = '';
    for(const msg of currentTurnUserMessages) {
      const text = (msg.parts ?? [])
        .filter((part: any) => part.type === 'text')
        .map((part: any) => part.text ?? '')
        .join('');
      messageToCompile += text + ' ';
    }
    return messageToCompile.trim();
  }
  // Enter edit mode for a user message: stash the current input, then load the
  // message's text into the textarea for the user to amend. Allowed mid-generation —
  // committing the edit stops the running turn (see submitEditMessage).
  function startEditMessage(message: any) {
    if (!editingEnabled.value) {
      return;
    }
    const turnId = message?.metadata?.turnId;
    const messageId = message?.id;
    if (!turnId || !messageId) {
      return;
    }
    if (editingMessageId.value === null) {
      savedUserInput.value = userMessageInput.value ?? '';
      savedAttachments.value = composerAttachments.attachments.value;
    }
    const text = getCompiledMessageTextWithSteeredParts(message);
    editingMessageId.value = messageId;
    editingMessageTurnId.value = turnId;
    userMessageInput.value = text;
    composerAttachments.setFromMessage(message.metadata?.attachments ?? []);
    nextTick(() => focusTextInput());
  }

  // Leave edit mode and restore whatever the user had been typing before.
  function exitEditMode() {
    userMessageInput.value = savedUserInput.value;
    savedUserInput.value = '';
    composerAttachments.attachments.value = savedAttachments.value;
    savedAttachments.value = [];
    editingMessageId.value = null;
    editingMessageTurnId.value = null;
  }

  function cancelEditMessage() {
    if (editingMessageId.value === null) {
      return;
    }
    composerAttachments.discardNewFiles();
    exitEditMode();
    nextTick(() => focusTextInput());
  }

  async function submitEditMessage(): Promise<boolean> {
    if (editingMessageId.value === null) {
      return false;
    }
    const text = trimmedUserMessage.value;
    const attachments = composerAttachments.attachments.value;
    if ((!text && attachments.length === 0) || composerAttachments.isUploading.value) {
      return false;
    }
    const messageId = editingMessageId.value;
    const turnId = editingMessageTurnId.value!;
    const editedMessage = currentChat.value?.messages.find((m: any) => m.id === messageId);
    const lastMessageText = getCompiledMessageTextWithSteeredParts(editedMessage);
    const lastFilePaths = (editedMessage?.metadata?.attachments ?? []).map((attachment: any) => attachment.filePath);
    const isUnchanged = lastMessageText.trim() === text
      && attachments.length === lastFilePaths.length
      && attachments.every((attachment, index) => attachment.filePath === lastFilePaths[index]);
    if (isUnchanged) {
      exitEditMode();
      return false;
    }
    // Upload before leaving edit mode, so a failed upload keeps the edit to retry.
    const uploaded = await composerAttachments.upload(activeSessionId.value!, attachments);
    if (!uploaded) {
      return false;
    }
    steerBuffer.clear();
    // Restore the stashed input and leave edit mode before the regeneration streams in.
    exitEditMode();
    await sendEditMessage({ messageId, turnId, text, attachments: uploaded });
    // the edit failed (e.g. the message was changed in another tab): the chat in the tab is out
    // of date, so it is replaced with the one the server has
    if (currentChat.value?.status === 'error') {
      adminforth.alert({ message: t('The message could not be edited, the chat is reloaded'), variant: 'warning' });
      await reloadSession(activeSessionId.value!);
      // the server refused the edit, so the typed text exists only here
      if (userMessageInput.value !== text && !currentChat.value?.messages.some((m: any) => m.metadata?.turnId === turnId && getCompiledMessageTextWithSteeredParts(m) === text)) {
        userMessageInput.value = [userMessageInput.value, text].filter(Boolean).join('\n');
      }
    }
    return true;
  }

  function openAgentPage(targetPath: string) {
    const internalRoute = resolveInternalRoute(targetPath, router.options.history.base);

    if (internalRoute === null) {
      console.warn('Ignoring external agent navigation target:', targetPath);
      return;
    }

    if (isFullScreen.value && !coreStore.isMobile) {
      setFullScreen(false);
    } else if (coreStore.isMobile && !isAudioChatMode.value) {
      setIsChatOpen(false);
    }

    void router.push(internalRoute);
  }

  return {
    //_________-Sessions management-_____________
    activeSessionId,
    currentSession,
    sessions,
    sessionList,
    setActiveSession,
    isSessionLoadFailed,
    reloadActiveSession: () => reloadSession(activeSessionId.value!),
    fetchSessionsList,
    renameSession,
    deleteSession,
    createPreSession,
    //____________________________________________
    regisrerTextInput,
    fetchPlaceholderMessages,
    stopPlaceholderAnimation,
    isChatOpen,
    setIsChatOpen,
    isSessionHistoryOpen,
    setSessionHistoryOpen,
    sendMessage,
    submitToolApproval,
    confirmExternalLink,
    userMessageInput,
    userMessagePlaceholder,
    placeholderMessages,
    chatMessages: computed(() => currentChat.value?.messages || []),
    trimmedUserMessage,
    isResponseInProgress,
    hasPendingToolApproval,
    isApprovalInProgress,
    isMessageInputBlocked,
    isTeleportedToBody,
    setIsTeleportedToBody,
    chatWidth,
    setChatWidth,
    focusTextInput,
    setFullScreen,
    isFullScreen,
    availableModes,
    activeModeName,
    setAvailableModes,
    setCurrentGenerationModeFromLocalStorage,
    setActiveMode,
    DEFAULT_CHAT_WIDTH,
    MAX_WIDTH,
    MIN_WIDTH,
    RESERVED_SYSTEM_MESSAGE_CONTENT,
    getLocalStorageItem,
    addDebugMessage,
    abortCurrentChatRequestAndAddSystemMessage,
    //_________-Message editing-_____________
    editingEnabled,
    setEditingEnabled,
    isEditingMessage,
    editingMessageId,
    editingMessageTurnId,
    startEditMessage,
    cancelEditMessage,
    submitEditMessage,
    //_______________________________________
    addSystemMessage,
    isAudioChatMode,
    setIsAudioChatMode,
    registerOnBeforeChatCloseCallback,
    addAgentMessage,
    addUserMessage,
    addDataToolCallMessage,
    addContinueOffer,
    openAgentPage,
    setCurrentChatStatus,
    updateLastAgentMessage,
    getCurrentChat: () => currentChat.value,
    //_________-Attachments-_____________
    attachments: composerAttachments.attachments,
    refreshAttachmentUrls: () => refreshAttachmentUrls(activeSessionId.value!),
    attachmentsConfig: composerAttachments.config,
    canAttachImages,
    setAttachmentsConfig: composerAttachments.setConfig,
    isUploadingAttachments: composerAttachments.isUploading,
    addAttachmentFiles: composerAttachments.addFiles,
    removeAttachment: composerAttachments.removeAttachment,
    //___________________________________
    //_________-Steer queue-_____________
    canSubmitUserMessage,
    submitUserMessage,
    isTurnActive,
    isFinalResponseStreaming,
    steerQueue: steerBuffer.queue,
    steerQueuedMessage: steerBuffer.steerQueuedMessage,
    removeQueuedMessage: steerBuffer.removeQueuedMessage,
    enqueueSteerMessage: steerBuffer.enqueue,
    //___________________________________
  }
})

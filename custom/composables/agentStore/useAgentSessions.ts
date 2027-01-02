import { computed, ref, type ComputedRef, type Ref, type ShallowRef } from 'vue';
import { callAdminForthApi } from '@/utils';
import { randomBrowserUUID } from '@/utils/browserUuid';
import type { Chat } from '../../chat';
import type { IAgentSession, IApprovalDescription, IAttachmentRef, IComposerAttachment, IMessageAttachment, ISessionsListItem, IPart } from '../../types';
import type { createAgentAttachments } from './useAgentAttachments';
import { ATTACHMENT_URLS_REFRESH_INTERVAL_MS, PRE_SESSION_ID, STEER_PERSIST_PREFIX } from './constants';
import { t } from '../../utils';

type AdminforthLike = {
  confirm(options: { title?: string; message?: string; yes?: string; no?: string; dangerous?: boolean }): Promise<boolean>;
  alert(options: { message: string; variant: 'danger' }): void;
};

type CreateAgentSessionManagerOptions = {
  activeSessionId: Ref<string | null>;
  currentSession: Ref<IAgentSession | null>;
  sessionList: Ref<ISessionsListItem[]>;
  sessions: Ref<Record<string, IAgentSession>>;
  currentChat: ShallowRef<Chat<any> | null | undefined>;
  trimmedUserMessage: ComputedRef<string>;
  isResponseInProgress: ComputedRef<boolean>;
  isMessageInputBlocked: ComputedRef<boolean>;
  userMessageInput: Ref<any>;
  lastMessage: Ref<string>;
  lastAttachments: Ref<IAttachmentRef[]>;
  composerAttachments: ReturnType<typeof createAgentAttachments>;
  blockCloseOfChat: Ref<boolean>;
  adminforth: AdminforthLike;
  setCurrentChat: (sessionId: string) => void;
  dropChat: (sessionId: string) => void;
  restorePendingToolApproval: (sessionId: string, approvals: IApprovalDescription[]) => void;
};

export function createAgentSessionManager({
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
  restorePendingToolApproval,
}: CreateAgentSessionManagerOptions) {
  function sortSessionsListByTimestamp(sessionsListToSort: ISessionsListItem[]) {
    return [...sessionsListToSort].sort((a: ISessionsListItem, b: ISessionsListItem) => b.timestamp.localeCompare(a.timestamp));
  }

  function saveCurrentSessionInCache() {
    if (currentSession.value) {
      currentSession.value.messages = currentChat.value?.messages.map((m: any) => {
        const text = m.parts.map((p: IPart) => p.type === 'text' ? p.text : '').join('');
        const turnId = m.metadata?.turnId;
        if (m.role === 'user' && m.metadata?.steer) {
          return { role: 'user', text: `${STEER_PERSIST_PREFIX}${text}`, turnId };
        }
        return { role: m.role, text, turnId, attachments: m.metadata?.attachments };
      }) || [];
      sessions.value[currentSession.value.sessionId] = currentSession.value;
    }
  }

  function mapStoredMessage(m: any): any[] {
    const turnId = m.turnId;
    const attachments = m.attachments;
    if (m.role === 'user' && typeof m.text === 'string' && m.text.includes(STEER_PERSIST_PREFIX)) {
      const [prompt, ...steers] = m.text.split(STEER_PERSIST_PREFIX);
      const mapped: any[] = [];
      if (prompt || attachments?.length) {
        mapped.push({ id: randomBrowserUUID(), role: 'user', metadata: { turnId, attachments }, parts: [{ type: 'text', text: prompt, state: 'done' }] });
      }
      for (const steer of steers) {
        mapped.push({
          id: randomBrowserUUID(),
          role: 'user',
          metadata: { turnId, steer: true },
          parts: [{ type: 'text', text: steer, state: 'done' }],
        });
      }
      return mapped;
    }
    return [{ id: randomBrowserUUID(), role: m.role, metadata: { turnId, attachments }, parts: [{ type: 'text', text: m.text, state: 'done' }] }];
  }

  function requestSessionInfo(sessionId: string) {
    return callAdminForthApi({
      method: 'POST',
      path: '/agent/get-session-info',
      body: { sessionId },
      silentError: true,
    });
  }

  // Image urls of private storages are signed for a while, but a loaded session stays in the
  // tab. A thumbnail which failed to load asks for fresh urls; not too often, so a file which is
  // really gone does not make it ask again and again.
  const attachmentUrlsRefreshedAt = new Map<string, number>();

  async function refreshAttachmentUrls(sessionId: string) {
    const refreshedAt = attachmentUrlsRefreshedAt.get(sessionId) ?? 0;
    if (Date.now() - refreshedAt < ATTACHMENT_URLS_REFRESH_INTERVAL_MS) {
      return;
    }
    attachmentUrlsRefreshedAt.set(sessionId, Date.now());
    const res = await requestSessionInfo(sessionId);
    if (res.error || activeSessionId.value !== sessionId) {
      return;
    }
    const urls = new Map<string, string>(res.session.messages
      .flatMap((m: any) => m.attachments ?? [])
      .map((attachment: IMessageAttachment) => [attachment.filePath, attachment.url]));
    currentChat.value!.messages = currentChat.value!.messages.map((m: any) => (m.metadata?.attachments ? {
      ...m,
      metadata: {
        ...m.metadata,
        attachments: m.metadata.attachments.map((attachment: IMessageAttachment) => ({
          ...attachment,
          url: urls.get(attachment.filePath) ?? attachment.url,
        })),
      },
    } : m));
  }

  // sessions the server gave no answer for: what they have is not known, so they are not shown as empty chats
  const failedSessionIds = ref(new Set<string>());
  const isSessionLoadFailed = computed(() => failedSessionIds.value.has(activeSessionId.value!) && !sessions.value[activeSessionId.value!]);

  async function fetchSession(sessionId: string) {
    try {
      const res = await requestSessionInfo(sessionId);
      if (!res) {
        failedSessionIds.value.add(sessionId);
        return;
      }
      failedSessionIds.value.delete(sessionId);
      if (res.error) {
        return;
      }
      sessions.value[sessionId] = res.session;
      if (activeSessionId.value !== sessionId) {
        return;
      }
      setCurrentChat(sessionId);
    } catch (error) {
      console.error('Error fetching session', error);
    }
  }

  async function setActiveSession(sessionId: string) {
    activeSessionId.value = sessionId;
    saveCurrentSessionInCache();
    if (!sessions.value[sessionId]) {
      await fetchSession(sessionId);
      if (activeSessionId.value !== sessionId) {
        return;
      }
    }
    currentSession.value = sessions.value[sessionId];
    setCurrentChat(sessionId);
    if (currentChat.value && currentChat.value.messages.length === 0) {
      // The session fetch can bail out (deleted/expired session), leaving no stored
      // messages — keep `messages` an array so consumers can iterate it safely.
      currentChat.value.messages = (currentSession.value?.messages ?? []).flatMap(mapStoredMessage);
      const lastChatMessage = currentChat.value.lastMessage;
      if (currentSession.value?.continueOffered && lastChatMessage?.role === 'assistant') {
        lastChatMessage.parts.push({ type: 'data-continue-offer', data: {} });
      }
      // Only the turns are stored; an approval the agent is still waiting on is replayed
      // from the backend so the user can answer it after a reload instead of being stuck.
      const pendingApprovals = currentSession.value?.pendingApprovals ?? [];
      if (pendingApprovals.length) {
        restorePendingToolApproval(sessionId, pendingApprovals);
      }
    }
  }

  /**
   * Shows the session as the server has it, dropping what the tab keeps (e.g. after a failed edit).
   * Returns false, with the chat left as it is, when the server did not return the session.
   */
  async function reloadSession(sessionId: string) {
    const res = await requestSessionInfo(sessionId);
    if (!res || res.error) {
      // an answer, e.g. about a deleted chat: a new try can not change it, and the next message starts a new chat
      if (res) failedSessionIds.value.delete(sessionId);
      return false;
    }
    sessions.value[sessionId] = res.session;
    dropChat(sessionId);
    if (activeSessionId.value === sessionId) {
      // without the current session, switching does not save the stale chat back to the cache
      currentSession.value = null;
      await setActiveSession(sessionId);
    }
    return true;
  }

  async function deletePreSession() {
    sessionList.value = sessionList.value.filter((s: ISessionsListItem) => s.sessionId !== PRE_SESSION_ID);
    if (activeSessionId.value === PRE_SESSION_ID) {
      activeSessionId.value = null;
      currentSession.value = null;
    }
  }

  async function createNewSession(triggerMessage?: string) {
    // the open chat exists but was not loaded, the message belongs to it
    if (isSessionLoadFailed.value) {
      await reloadSession(activeSessionId.value!);
      return;
    }
    try {
      const res = await callAdminForthApi({
        method: 'POST',
        path: '/agent/create-session',
        body: {
          triggerMessage
        },
      });
      if (res.error) {
        console.error('Error creating new session:', res.error);
        adminforth.alert({ message: res.error, variant: 'danger' });
        return;
      }
      deletePreSession();
      sessions.value[res.sessionId] = res;
      sessionList.value.unshift({
        sessionId: res.sessionId,
        title: res.title,
        timestamp: new Date().toISOString(),
      });
      setActiveSession(res.sessionId);
    } catch (error) {
      console.error('Error creating new session', error);
    }
  }

  const isSending = ref(false);

  async function sendMessage(explicitMessage?: string) {
    // `explicitMessage` is used to drain a buffered (queued) message; without it we send
    // whatever is currently typed in the input, with the images attached in the composer.
    const message = (explicitMessage ?? trimmedUserMessage.value).trim();
    const attachments = explicitMessage === undefined ? composerAttachments.attachments.value : [];
    if ((!message && attachments.length === 0) || isMessageInputBlocked.value || composerAttachments.isUploading.value || isSending.value) {
      return;
    }
    const isTyped = explicitMessage === undefined;
    // the chat the user opened still loads: the text stays in the input instead of going to the chat before
    if (isTyped && currentSession.value && currentSession.value.sessionId !== activeSessionId.value) {
      return;
    }
    // cleared before the requests, so a text typed meanwhile is not lost
    if (isTyped) {
      userMessageInput.value = '';
    }
    isSending.value = true;
    let isSent = false;
    try {
      isSent = await sendToSession(message, attachments);
    } finally {
      isSending.value = false;
      if (isTyped && !isSent) {
        userMessageInput.value = [message, userMessageInput.value].filter(Boolean).join('\n');
      }
    }
    if (isTyped && isSent) {
      composerAttachments.attachments.value = composerAttachments.attachments.value.filter((attachment) => !attachments.includes(attachment));
    }
  }

  /** Returns false when the message did not go out, the reason is already shown to the user. */
  async function sendToSession(message: string, attachments: IComposerAttachment[]) {
    if (!currentSession.value || currentSession.value.sessionId === PRE_SESSION_ID) {
      const failedSessionId = isSessionLoadFailed.value ? activeSessionId.value : null;
      await createNewSession(message || t('Image'));
      // the reason is already shown, the message goes back to the input to send again
      if (!currentSession.value || currentSession.value.sessionId === PRE_SESSION_ID || isMessageInputBlocked.value) {
        return false;
      }
      // another chat was opened meanwhile, the message is not for it
      if (failedSessionId && currentSession.value.sessionId !== failedSessionId) {
        return false;
      }
    }
    // Images are uploaded only now: the upload URL is issued for an existing session.
    const uploaded = await composerAttachments.upload(currentSession.value!.sessionId, attachments);
    if (!uploaded) {
      return false;
    }
    currentSession.value!.timestamp = new Date().toISOString();
    sessionList.value = sortSessionsListByTimestamp(sessionList.value.map((s: ISessionsListItem) => s.sessionId === currentSession.value?.sessionId ? {
      ...s,
      timestamp: currentSession.value?.timestamp || s.timestamp,
    } : s));
    lastMessage.value = message;
    lastAttachments.value = uploaded.refs;
    currentChat.value?.sendMessage({
      text: message,
      metadata: { attachments: uploaded.shown },
    });
    return true;
  }

  async function createPreSession() {
    saveCurrentSessionInCache();
    if (!sessionList.value.some((s: ISessionsListItem) => s.sessionId === PRE_SESSION_ID)) {
      sessionList.value.unshift({
        sessionId: PRE_SESSION_ID,
        title: 'New Session',
        timestamp: new Date().toISOString(),
      });
    }

    activeSessionId.value = PRE_SESSION_ID;
    currentSession.value = {
      sessionId: PRE_SESSION_ID,
      title: 'New Session',
      timestamp: new Date().toISOString(),
      messages: [],
    };
    sessions.value[PRE_SESSION_ID] = currentSession.value;
    setCurrentChat(PRE_SESSION_ID);
  }

  /** The chat may be deleted in another tab, so the list is read again. */
  async function showChangeError(error: string) {
    adminforth.alert({ message: error, variant: 'danger' });
    const preSession = sessionList.value.find((s: ISessionsListItem) => s.sessionId === PRE_SESSION_ID);
    await fetchSessionsList();
    if (preSession && !sessionList.value.includes(preSession)) {
      sessionList.value.unshift(preSession);
    }
  }

  async function renameSession(sessionId: string, title: string) {
    const res = await callAdminForthApi({
      method: 'POST',
      path: '/agent/rename-session',
      body: { sessionId, title },
    });
    if (!res) {
      return;
    }
    if (res.error) {
      console.error('Error renaming session:', res.error);
      await showChangeError(res.error);
      return;
    }
    sessionList.value.find((s: ISessionsListItem) => s.sessionId === sessionId)!.title = res.title;
    // a loaded session is cached apart from the list, and the open one is shown in the header
    if (sessions.value[sessionId]) {
      sessions.value[sessionId].title = res.title;
    }
    if (currentSession.value?.sessionId === sessionId) {
      currentSession.value.title = res.title;
    }
  }

  async function deleteSession(sessionId: string) {
    if (sessionId === PRE_SESSION_ID) {
      deletePreSession();
      return;
    }
    blockCloseOfChat.value = true;
    const isConfirmed = await adminforth.confirm({title: t('Are you sure, that you want to delete this session?'), message: t('This process is irreversible.'), yes: 'Yes', no: 'No', dangerous: true});
    blockCloseOfChat.value = false;
    if (!isConfirmed) {
      return;
    }
    try {
      const res = await callAdminForthApi({
        method: 'POST',
        path: '/agent/delete-session',
        body: { sessionId },
      });
      if (!res) {
        return;
      }
      if (res.error) {
        console.error('Error deleting session:', res.error);
        await showChangeError(res.error);
        // gone on the server already: close it here too
        if (sessionList.value.some((s: ISessionsListItem) => s.sessionId === sessionId)) {
          return;
        }
      }
      delete sessions.value[sessionId];
      sessionList.value = sessionList.value.filter((s: ISessionsListItem) => s.sessionId !== sessionId);
      if (activeSessionId.value === sessionId) {
        activeSessionId.value = null;
        currentSession.value = null;
      }
    } catch (error) {
      console.error('Error deleting session', error);
    }
    if (!activeSessionId.value) {
      createPreSession();
    }
  }

  async function fetchSessionsList() {
    try {
      const res = await callAdminForthApi({
        method: 'POST',
        path: '/agent/get-sessions',
        body: {
          limit: 100,
        },
      });
      if (res.error) {
        console.error('Error fetching sessions list:', res.error);
        return;
      }
      sessionList.value = res.sessions;
    } catch (error) {
      console.error('Error fetching sessions list', error);
    }
  }

  function addDebugMessage(message: string) {
    const debugMessage = {
      role: 'assistant',
      parts: [{
        type: 'text',
        text: message,
        state: 'done',
      }]
    };
    currentChat.value?.messages.push(debugMessage);
  }

  async function addSystemMessage(message: string) {
    if (!currentSession.value || currentSession.value.sessionId === PRE_SESSION_ID) {
      await createNewSession('Audio chat');
    }
    const systemMessage = {
      role: 'system',
      parts: [{
        type: 'text',
        text: message,
        state: 'done',
      }]
    };
    currentChat.value?.messages.push(systemMessage);
    try {
      const res = await callAdminForthApi({
        method: 'POST',
        path: '/agent/add-system-message-to-turns',
        body: {
          sessionId: activeSessionId.value,
          systemMessage: message,
        },
      });
    } catch (error) {
      console.error('Error adding system message', error);
    }
  }

  // the messages of a voice answer go to the chat where the user asked, another one may be open by then
  function addAgentMessage(message: string, chat = currentChat.value) {
    const agentMessage = {
      role: 'assistant',
      parts: [{
        type: 'text',
        text: message,
        state: 'done',
      }]
    };
    chat?.messages.push(agentMessage);
  }

  function updateLastAgentMessage(message: string, chat = currentChat.value) {
    const lastMsg = chat?.lastMessage;
    if (lastMsg && lastMsg.role === 'assistant') {
      lastMsg.parts = [{
        type: 'text',
        text: message,
        state: 'done',
      }];
      chat?.messages.splice(chat.messages.length - 1, 1, lastMsg);
    } else {
      addAgentMessage(message, chat);
    }
  }

  function addUserMessage(message: string, chat = currentChat.value) {
    const userMessage = {
      role: 'user',
      parts: [{
        type: 'text',
        text: message,
        state: 'done',
      }]
    };
    chat?.messages.push(userMessage);
  }


  function addDataToolCallMessage(data: any, chat = currentChat.value) {
    const lastMessage = chat?.lastMessage;
    if (lastMessage.role === 'assistant') {
      lastMessage.parts.push({
        type: 'data-tool-call',
        data,
      });
      chat?.messages.splice(chat.messages.length - 1, 1, lastMessage);
    } else {
      const toolCallMessage = {
        role: 'assistant',
        parts: [{
          type: 'data-tool-call',
          data,
        }]
      };
      chat?.messages.push(toolCallMessage);
    }
  }

  function addContinueOffer(chat = currentChat.value) {
    const lastMessage = chat!.lastMessage;
    lastMessage.parts.push({ type: 'data-continue-offer', data: {} });
    chat!.messages.splice(chat!.messages.length - 1, 1, lastMessage);
  }

  function setCurrentChatStatus(status: any, chat = currentChat.value) { // ChatStatus type
    (chat as any)?.setStatus({status});
  }

  return {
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
  };
}

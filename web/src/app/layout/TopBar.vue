<script setup lang="ts">
import { computed } from 'vue'
import { authSession } from '../../modules/auth/session'

defineProps<{ title: string; crumb: string; showComputeRecharge?: boolean }>()

const canConfigureModels = computed(() => {
  const user = authSession.user
  if (!user) return false
  return user.isSystemAdmin === true || authSession.workspaces.some(workspace =>
    workspace.id === user.workspaceId && workspace.membershipActive !== false
    && (workspace.role === 'owner' || workspace.role === 'admin'))
})
</script>

<template>
  <header class="topbar">
    <div><h1>{{ title }}</h1><div class="crumb">{{ crumb }}</div></div>
    <div v-if="showComputeRecharge || !authSession.user" class="topbar-user">
      <router-link v-if="!authSession.user" class="btn btn-ghost" to="/login">登录</router-link>
      <a v-if="showComputeRecharge" class="topbar-action-link" href="https://ai.longdaoec.com" target="_blank" rel="noopener">算力充值 <span aria-hidden="true">→</span></a>
      <router-link v-if="showComputeRecharge && canConfigureModels" class="topbar-action-link" :to="{ name: 'enterprise-ai' }">去配置</router-link>
    </div>
  </header>
</template>

<style scoped>
.topbar-user {
  justify-content: flex-end;
  margin-inline-start: auto;
}

.topbar-action-link {
  color: var(--primary-d);
  font-size: 17px;
  font-weight: 650;
  text-decoration: underline;
  text-decoration-thickness: 2px;
  text-underline-offset: 4px;
  white-space: nowrap;
}

.topbar-action-link:hover,
.topbar-action-link:focus-visible {
  color: #0e7490;
}

.topbar-action-link:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 4px;
}
</style>

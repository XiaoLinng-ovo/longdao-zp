<script setup lang="ts">
import { RefreshCw } from '@lucide/vue'
import type { RoleReviewProgress } from '../api'
defineProps<{ progress: RoleReviewProgress; retrying: boolean }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <div class="role-review-progress" role="status" aria-label="角色识别进度">
    <span class="progress-title">{{ progress.phase === 'live' ? '实时角色识别' : progress.phase === 'final' ? '最终角色识别' : progress.phase === 'text_processing' ? '最终文本整理' : '角色识别' }}</span>
    <span v-if="progress.phase !== 'text_processing'">已处理 {{ progress.completed }}/{{ progress.total }} 段</span>
    <span v-if="progress.pending">待处理 {{ progress.pending }} 段</span>
    <span v-if="progress.retrying">等待重试 {{ progress.retrying }} 段</span>
    <span v-if="progress.refining">尾部补判 {{ progress.refining }} 段</span>
    <span v-if="progress.uncertain">角色不确定 {{ progress.uncertain }} 段</span>
    <span v-if="progress.failed" class="progress-failed">失败 {{ progress.failed }} 段</span>
    <span v-if="!progress.total && (progress.status === 'pending' || progress.status === 'processing')">排队中</span>
    <button v-if="progress.failed" type="button" class="retry-role" :disabled="retrying || progress.status === 'processing'" title="重试失败片段" @click="$emit('retry')">
      <RefreshCw :size="14" aria-hidden="true" />{{ retrying ? '正在提交' : '重试失败片段' }}
    </button>
  </div>
</template>

<style scoped>
.role-review-progress { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 10px 0; border-bottom: 1px solid #e2e8f0; color: #475569; font-size: 13px; }
.progress-title { color: #0f172a; font-weight: 600; }
.progress-failed { color: #b45309; }
.retry-role { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 30px; padding: 4px 8px; border: 1px solid #cbd5e1; border-radius: 4px; background: #fff; color: #334155; font: inherit; cursor: pointer; }
.retry-role:disabled { opacity: .55; cursor: default; }
</style>

export function safeText(value){
 const text=String(value||'').slice(0,50000)
 if(/-----BEGIN [^\n]*PRIVATE KEY|(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passphrase|cookie)["']?\s*[:=]|(?:bearer|basic)\s+[a-z0-9+/_.=-]{5,}|(?:\bsk-|\bghp_|\bgithub_pat_|\bAKIA|\bAIza)[\w-]{8,}|:\/\/[^\/\s]+:[^\/\s]+@/i.test(text))return '检测到可能的敏感字段，已隐藏整条指令。'
 return text.replace(/[A-Za-z0-9+_/-]{48,}={0,2}/g,'[长标识已隐藏]').trim()
}

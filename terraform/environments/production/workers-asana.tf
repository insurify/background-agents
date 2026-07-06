# =============================================================================
# Asana Bot Worker
# =============================================================================

# Build asana-bot worker bundle (only runs during apply, not plan)
resource "null_resource" "asana_bot_build" {
  count = var.enable_asana_bot ? 1 : 0

  triggers = {
    always_run = timestamp()
  }

  provisioner "local-exec" {
    command     = "npm run build"
    working_dir = "${var.project_root}/packages/asana-bot"
  }
}

module "asana_bot_worker" {
  count  = var.enable_asana_bot ? 1 : 0
  source = "../../modules/cloudflare-worker"

  account_id       = var.cloudflare_account_id
  worker_name      = "open-inspect-asana-bot-${local.name_suffix}"
  worker_subdomain = var.cloudflare_worker_subdomain
  script_path      = local.asana_bot_script_path

  kv_namespaces = [
    {
      binding_name = "ASANA_KV"
      namespace_id = module.asana_kv[0].namespace_id
    }
  ]

  service_bindings = [
    {
      binding_name = "CONTROL_PLANE"
      service_name = "open-inspect-control-plane-${local.name_suffix}"
    }
  ]

  enable_service_bindings = var.enable_service_bindings

  plain_text_bindings = [
    { name = "CONTROL_PLANE_URL", value = local.control_plane_url },
    { name = "WEB_APP_URL", value = local.web_app_url },
    { name = "DEPLOYMENT_NAME", value = var.deployment_name },
    { name = "APP_NAME", value = var.app_name },
    { name = "DEFAULT_MODEL", value = "claude-sonnet-4-6" },
    { name = "ASANA_BOT_USER_GID", value = var.asana_bot_user_gid },
    { name = "ASANA_WORKSPACE_GID", value = var.asana_workspace_gid },
    { name = "WORKER_URL", value = "https://open-inspect-asana-bot-${local.name_suffix}.${var.cloudflare_worker_subdomain}.workers.dev" },
  ]

  secrets = [
    { name = "ASANA_PAT", value = var.asana_pat },
    { name = "INTERNAL_CALLBACK_SECRET", value = var.internal_callback_secret },
    { name = "ANTHROPIC_API_KEY", value = var.anthropic_api_key },
  ]

  compatibility_date  = "2024-09-23"
  compatibility_flags = ["nodejs_compat"]

  depends_on = [null_resource.asana_bot_build[0], module.asana_kv[0]]
}

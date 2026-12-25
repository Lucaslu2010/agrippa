package gap

type Kind string

const (
	Register               Kind = "register"
	Ask                    Kind = "ask"
	Answer                 Kind = "answer"
	TaskSend               Kind = "task_send"
	TaskAccept             Kind = "task_accept"
	TaskStatus             Kind = "task_status"
	TaskProgress           Kind = "task_progress"
	TaskResult             Kind = "task_result"
	TaskCancel             Kind = "task_cancel"
	TaskContinue           Kind = "task_continue"
	SubscribeConversation  Kind = "subscribe_conversation"
	SyncConversation       Kind = "sync_conversation"
	ConversationEvent      Kind = "conversation_event"
	WorkspaceManifest      Kind = "workspace_manifest"
	WorkspaceRequest       Kind = "workspace_request"
	WorkspaceChunk         Kind = "workspace_chunk"
	WorkspaceApplied       Kind = "workspace_applied"
	SyncWorkspace          Kind = "sync_workspace"
	ArtifactRequest        Kind = "artifact_request"
	ArtifactChunk          Kind = "artifact_chunk"
	SideTaskStart          Kind = "side_task_start"
	SideTaskMessage        Kind = "side_task_message"
	SideTaskResult         Kind = "side_task_result"
	SideTaskStop           Kind = "side_task_stop"
	InspectSideTask        Kind = "inspect_side_task"
	ListSideTasks          Kind = "list_side_tasks"
	ListConversations      Kind = "list_conversations"
	ListTasks              Kind = "list_tasks"
	InspectTask            Kind = "inspect_task"
	ListArtifacts          Kind = "list_artifacts"
	InspectArtifact        Kind = "inspect_artifact"
	ListDevices            Kind = "list_devices"
	InspectDevice          Kind = "inspect_device"
	InspectDiagnostics     Kind = "inspect_diagnostics"
	ListModels             Kind = "list_models"
	EnableModel            Kind = "enable_model"
	DisableModel           Kind = "disable_model"
	ReorderModel           Kind = "reorder_model"
	RefreshModels          Kind = "refresh_models"
	ListProviders          Kind = "list_providers"
	CreateProvider         Kind = "create_provider"
	UpdateProvider         Kind = "update_provider"
	PauseProvider          Kind = "pause_provider"
	DeleteProvider         Kind = "delete_provider"
	TestProvider           Kind = "test_provider"
	ProviderAuthStart      Kind = "provider_auth_start"
	ProviderAuthPoll       Kind = "provider_auth_poll"
	ProviderAuthDisconnect Kind = "provider_auth_disconnect"
	GetSettingsProfile     Kind = "get_settings_profile"
	PutSettingsProfile     Kind = "put_settings_profile"
	SyncSettingsProfile    Kind = "sync_settings_profile"
	SendMessage            Kind = "send_message"
	DeliveryAck            Kind = "delivery_ack"
	Status                 Kind = "status"
	Event                  Kind = "event"
)

func validKind(kind Kind) bool {
	switch kind {
	case Register, Ask, Answer, TaskSend, TaskAccept,
		TaskStatus, TaskProgress, TaskResult, TaskCancel, TaskContinue,
		SubscribeConversation, SyncConversation, ConversationEvent, WorkspaceManifest, WorkspaceRequest,
		WorkspaceChunk, WorkspaceApplied, SyncWorkspace, ArtifactRequest, ArtifactChunk,
		SideTaskStart, SideTaskMessage, SideTaskResult, SideTaskStop, InspectSideTask,
		ListSideTasks, ListConversations, ListTasks, InspectTask, ListArtifacts,
		InspectArtifact, ListDevices, InspectDevice, InspectDiagnostics, ListModels,
		EnableModel, DisableModel, ReorderModel, RefreshModels, ListProviders,
		CreateProvider, UpdateProvider, PauseProvider, DeleteProvider, TestProvider,
		ProviderAuthStart, ProviderAuthPoll, ProviderAuthDisconnect, GetSettingsProfile, PutSettingsProfile,
		SyncSettingsProfile, SendMessage, DeliveryAck, Status, Event:
		return true
	}
	return false
}

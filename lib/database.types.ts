export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.1"
  }
  public: {
    Tables: {
      account_deletion_events: {
        Row: {
          actor_id: string
          created_at: string
          id: number
          new_status: string
          previous_status: string
          request_id: string
        }
        ComputedFields: never
        Insert: {
          actor_id: string
          created_at?: string
          id?: never
          new_status: string
          previous_status: string
          request_id: string
        }
        Update: {
          actor_id?: string
          created_at?: string
          id?: never
          new_status?: string
          previous_status?: string
          request_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "account_deletion_events_request_id_fkey"
            columns: ["request_id"]
            isOneToOne: false
            referencedRelation: "account_deletion_requests"
            referencedColumns: ["id"]
          },
        ]
      }
      account_deletion_requests: {
        Row: {
          completed_at: string | null
          completion_reference: string | null
          confirmation_sent_at: string | null
          due_at: string
          id: string
          processed_by: string | null
          requested_at: string
          retention_summary: string | null
          status: string
          subject_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          completed_at?: string | null
          completion_reference?: string | null
          confirmation_sent_at?: string | null
          due_at?: string
          id?: string
          processed_by?: string | null
          requested_at?: string
          retention_summary?: string | null
          status?: string
          subject_id: string
          updated_at?: string
        }
        Update: {
          completed_at?: string | null
          completion_reference?: string | null
          confirmation_sent_at?: string | null
          due_at?: string
          id?: string
          processed_by?: string | null
          requested_at?: string
          retention_summary?: string | null
          status?: string
          subject_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      ai_providers: {
        Row: {
          api_key_encrypted: string | null
          base_url: string | null
          created_at: string
          default_model: string | null
          docs_url: string | null
          enabled: boolean
          id: string
          models: NonNullable<Json>
          name: string
          slug: string
          sort_order: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          api_key_encrypted?: string | null
          base_url?: string | null
          created_at?: string
          default_model?: string | null
          docs_url?: string | null
          enabled?: boolean
          id?: string
          models?: NonNullable<Json>
          name: string
          slug: string
          sort_order?: number
          updated_at?: string
        }
        Update: {
          api_key_encrypted?: string | null
          base_url?: string | null
          created_at?: string
          default_model?: string | null
          docs_url?: string | null
          enabled?: boolean
          id?: string
          models?: NonNullable<Json>
          name?: string
          slug?: string
          sort_order?: number
          updated_at?: string
        }
        Relationships: []
      }
      audit_logs: {
        Row: {
          action: string
          actor_id: string | null
          created_at: string
          gym_id: string | null
          id: string
          ip_address: string | null
          new_values: Json | null
          old_values: Json | null
          record_id: string | null
          table_name: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          action: string
          actor_id?: string | null
          created_at?: string
          gym_id?: string | null
          id?: string
          ip_address?: string | null
          new_values?: Json | null
          old_values?: Json | null
          record_id?: string | null
          table_name: string
          user_id?: string | null
        }
        Update: {
          action?: string
          actor_id?: string | null
          created_at?: string
          gym_id?: string | null
          id?: string
          ip_address?: string | null
          new_values?: Json | null
          old_values?: Json | null
          record_id?: string | null
          table_name?: string
          user_id?: string | null
        }
        Relationships: []
      }
      auth_challenges: {
        Row: {
          attempts: number
          code_hash: string
          consumed_at: string | null
          created_at: string
          email: string
          expires_at: string
          id: string
          ip: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          code_hash: string
          consumed_at?: string | null
          created_at?: string
          email: string
          expires_at: string
          id?: string
          ip?: string | null
          user_id: string
        }
        Update: {
          attempts?: number
          code_hash?: string
          consumed_at?: string | null
          created_at?: string
          email?: string
          expires_at?: string
          id?: string
          ip?: string | null
          user_id?: string
        }
        Relationships: []
      }
      business_hours: {
        Row: {
          close_time: string | null
          created_at: string | null
          day_of_week: number
          gym_id: string | null
          id: string
          is_closed: boolean | null
          open_time: string | null
          session: string
        }
        ComputedFields: never
        Insert: {
          close_time?: string | null
          created_at?: string | null
          day_of_week: number
          gym_id?: string | null
          id?: string
          is_closed?: boolean | null
          open_time?: string | null
          session?: string
        }
        Update: {
          close_time?: string | null
          created_at?: string | null
          day_of_week?: number
          gym_id?: string | null
          id?: string
          is_closed?: boolean | null
          open_time?: string | null
          session?: string
        }
        Relationships: [
          {
            foreignKeyName: "business_hours_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      check_ins: {
        Row: {
          check_in_method: string | null
          checked_in_at: string | null
          checked_out_at: string | null
          created_at: string | null
          device_info: string | null
          gym_id: string | null
          id: string
          member_id: string | null
          notes: string | null
          status: string | null
        }
        ComputedFields: never
        Insert: {
          check_in_method?: string | null
          checked_in_at?: string | null
          checked_out_at?: string | null
          created_at?: string | null
          device_info?: string | null
          gym_id?: string | null
          id?: string
          member_id?: string | null
          notes?: string | null
          status?: string | null
        }
        Update: {
          check_in_method?: string | null
          checked_in_at?: string | null
          checked_out_at?: string | null
          created_at?: string | null
          device_info?: string | null
          gym_id?: string | null
          id?: string
          member_id?: string | null
          notes?: string | null
          status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "check_ins_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "check_ins_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      checkin_codes: {
        Row: {
          code: string
          created_at: string
          expires_at: string
          gym_id: string
          id: string
          member_id: string
          source: string
          used_at: string | null
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          expires_at: string
          gym_id: string
          id?: string
          member_id: string
          source?: string
          used_at?: string | null
        }
        Update: {
          code?: string
          created_at?: string
          expires_at?: string
          gym_id?: string
          id?: string
          member_id?: string
          source?: string
          used_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "checkin_codes_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "checkin_codes_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      class_bookings: {
        Row: {
          booked_at: string | null
          booking_date: string | null
          cancellation_reason: string | null
          cancelled_at: string | null
          checked_in: boolean | null
          class_id: string | null
          class_schedule_id: string | null
          gym_id: string | null
          id: string
          member_id: string | null
          status: string | null
        }
        ComputedFields: never
        Insert: {
          booked_at?: string | null
          booking_date?: string | null
          cancellation_reason?: string | null
          cancelled_at?: string | null
          checked_in?: boolean | null
          class_id?: string | null
          class_schedule_id?: string | null
          gym_id?: string | null
          id?: string
          member_id?: string | null
          status?: string | null
        }
        Update: {
          booked_at?: string | null
          booking_date?: string | null
          cancellation_reason?: string | null
          cancelled_at?: string | null
          checked_in?: boolean | null
          class_id?: string | null
          class_schedule_id?: string | null
          gym_id?: string | null
          id?: string
          member_id?: string | null
          status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "class_bookings_class_id_fkey"
            columns: ["class_id"]
            isOneToOne: false
            referencedRelation: "classes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "class_bookings_class_schedule_id_fkey"
            columns: ["class_schedule_id"]
            isOneToOne: false
            referencedRelation: "class_schedules"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "class_bookings_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "class_bookings_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      class_schedules: {
        Row: {
          class_id: string | null
          created_at: string | null
          day_of_week: number
          end_time: string
          gym_id: string | null
          id: string
          instructor_id: string | null
          is_active: boolean | null
          room: string | null
          start_time: string
        }
        ComputedFields: never
        Insert: {
          class_id?: string | null
          created_at?: string | null
          day_of_week: number
          end_time: string
          gym_id?: string | null
          id?: string
          instructor_id?: string | null
          is_active?: boolean | null
          room?: string | null
          start_time: string
        }
        Update: {
          class_id?: string | null
          created_at?: string | null
          day_of_week?: number
          end_time?: string
          gym_id?: string | null
          id?: string
          instructor_id?: string | null
          is_active?: boolean | null
          room?: string | null
          start_time?: string
        }
        Relationships: [
          {
            foreignKeyName: "class_schedules_class_id_fkey"
            columns: ["class_id"]
            isOneToOne: false
            referencedRelation: "classes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "class_schedules_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "class_schedules_instructor_id_fkey"
            columns: ["instructor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      classes: {
        Row: {
          category: string | null
          created_at: string | null
          day_of_week: string
          description: string | null
          duration_minutes: number | null
          end_time: string
          gym_id: string | null
          id: string
          instructor: string | null
          instructor_id: string | null
          is_active: boolean | null
          level: string | null
          max_capacity: number | null
          name: string
          start_time: string
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          category?: string | null
          created_at?: string | null
          day_of_week?: string
          description?: string | null
          duration_minutes?: number | null
          end_time?: string
          gym_id?: string | null
          id?: string
          instructor?: string | null
          instructor_id?: string | null
          is_active?: boolean | null
          level?: string | null
          max_capacity?: number | null
          name: string
          start_time?: string
          updated_at?: string | null
        }
        Update: {
          category?: string | null
          created_at?: string | null
          day_of_week?: string
          description?: string | null
          duration_minutes?: number | null
          end_time?: string
          gym_id?: string | null
          id?: string
          instructor?: string | null
          instructor_id?: string | null
          is_active?: boolean | null
          level?: string | null
          max_capacity?: number | null
          name?: string
          start_time?: string
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "classes_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "classes_instructor_id_fkey"
            columns: ["instructor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      client_errors: {
        Row: {
          created_at: string | null
          error_type: string | null
          gym_id: string | null
          id: string
          message: string | null
          page: string | null
          page_url: string | null
          severity: string | null
          stack: string | null
          user_agent: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          error_type?: string | null
          gym_id?: string | null
          id?: string
          message?: string | null
          page?: string | null
          page_url?: string | null
          severity?: string | null
          stack?: string | null
          user_agent?: string | null
          user_id?: string | null
        }
        Update: {
          created_at?: string | null
          error_type?: string | null
          gym_id?: string | null
          id?: string
          message?: string | null
          page?: string | null
          page_url?: string | null
          severity?: string | null
          stack?: string | null
          user_agent?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "client_errors_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      email_events: {
        Row: {
          created_at: string
          email_id: string | null
          event_id: string
          gym_id: string | null
          payload: Json | null
          recipient: string | null
          subject: string | null
          template: string | null
          type: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email_id?: string | null
          event_id: string
          gym_id?: string | null
          payload?: Json | null
          recipient?: string | null
          subject?: string | null
          template?: string | null
          type?: string | null
        }
        Update: {
          created_at?: string
          email_id?: string | null
          event_id?: string
          gym_id?: string | null
          payload?: Json | null
          recipient?: string | null
          subject?: string | null
          template?: string | null
          type?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "email_events_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      email_suppressions: {
        Row: {
          address: string
          created_at: string
          detail: string | null
          reason: string
        }
        ComputedFields: never
        Insert: {
          address: string
          created_at?: string
          detail?: string | null
          reason: string
        }
        Update: {
          address?: string
          created_at?: string
          detail?: string | null
          reason?: string
        }
        Relationships: []
      }
      equipment: {
        Row: {
          category: string | null
          created_at: string | null
          description: string | null
          gym_id: string | null
          id: string
          last_maintenance_date: string | null
          location: string | null
          maintenance_notes: string | null
          name: string
          next_maintenance_date: string | null
          photo_url: string | null
          purchase_date: string | null
          purchase_price: number | null
          serial_number: string | null
          status: string | null
          updated_at: string | null
          vendor: string | null
          warranty_expiry: string | null
        }
        ComputedFields: never
        Insert: {
          category?: string | null
          created_at?: string | null
          description?: string | null
          gym_id?: string | null
          id?: string
          last_maintenance_date?: string | null
          location?: string | null
          maintenance_notes?: string | null
          name: string
          next_maintenance_date?: string | null
          photo_url?: string | null
          purchase_date?: string | null
          purchase_price?: number | null
          serial_number?: string | null
          status?: string | null
          updated_at?: string | null
          vendor?: string | null
          warranty_expiry?: string | null
        }
        Update: {
          category?: string | null
          created_at?: string | null
          description?: string | null
          gym_id?: string | null
          id?: string
          last_maintenance_date?: string | null
          location?: string | null
          maintenance_notes?: string | null
          name?: string
          next_maintenance_date?: string | null
          photo_url?: string | null
          purchase_date?: string | null
          purchase_price?: number | null
          serial_number?: string | null
          status?: string | null
          updated_at?: string | null
          vendor?: string | null
          warranty_expiry?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "equipment_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      equipment_maintenance: {
        Row: {
          cost: number | null
          created_at: string | null
          description: string | null
          equipment_id: string
          gym_id: string
          id: string
          maintenance_type: string
          next_due: string | null
          notes: string | null
          performed_at: string | null
          performed_by: string | null
          status: string | null
        }
        ComputedFields: never
        Insert: {
          cost?: number | null
          created_at?: string | null
          description?: string | null
          equipment_id: string
          gym_id: string
          id?: string
          maintenance_type: string
          next_due?: string | null
          notes?: string | null
          performed_at?: string | null
          performed_by?: string | null
          status?: string | null
        }
        Update: {
          cost?: number | null
          created_at?: string | null
          description?: string | null
          equipment_id?: string
          gym_id?: string
          id?: string
          maintenance_type?: string
          next_due?: string | null
          notes?: string | null
          performed_at?: string | null
          performed_by?: string | null
          status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "equipment_maintenance_equipment_id_fkey"
            columns: ["equipment_id"]
            isOneToOne: false
            referencedRelation: "equipment"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "equipment_maintenance_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      expenses: {
        Row: {
          amount: number
          category: string
          created_at: string | null
          created_by: string | null
          description: string | null
          expense_date: string | null
          gym_id: string | null
          id: string
          is_recurring: boolean | null
          receipt_url: string | null
          recurring_frequency: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          category: string
          created_at?: string | null
          created_by?: string | null
          description?: string | null
          expense_date?: string | null
          gym_id?: string | null
          id?: string
          is_recurring?: boolean | null
          receipt_url?: string | null
          recurring_frequency?: string | null
        }
        Update: {
          amount?: number
          category?: string
          created_at?: string | null
          created_by?: string | null
          description?: string | null
          expense_date?: string | null
          gym_id?: string | null
          id?: string
          is_recurring?: boolean | null
          receipt_url?: string | null
          recurring_frequency?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "expenses_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      export_logs: {
        Row: {
          created_at: string | null
          filter: string | null
          gym_id: string | null
          id: string
          member_count: number | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          filter?: string | null
          gym_id?: string | null
          id?: string
          member_count?: number | null
        }
        Update: {
          created_at?: string | null
          filter?: string | null
          gym_id?: string | null
          id?: string
          member_count?: number | null
        }
        Relationships: []
      }
      gym_ai_settings: {
        Row: {
          api_key_encrypted: string | null
          created_at: string
          enabled: boolean
          gym_id: string
          handoff_keywords: string[]
          max_tokens: number
          model: string | null
          monthly_token_cap: number
          provider_slug: string | null
          system_prompt: string | null
          temperature: number
          tokens_used_this_month: number
          updated_at: string
          usage_period_start: string
        }
        ComputedFields: never
        Insert: {
          api_key_encrypted?: string | null
          created_at?: string
          enabled?: boolean
          gym_id: string
          handoff_keywords?: string[]
          max_tokens?: number
          model?: string | null
          monthly_token_cap?: number
          provider_slug?: string | null
          system_prompt?: string | null
          temperature?: number
          tokens_used_this_month?: number
          updated_at?: string
          usage_period_start?: string
        }
        Update: {
          api_key_encrypted?: string | null
          created_at?: string
          enabled?: boolean
          gym_id?: string
          handoff_keywords?: string[]
          max_tokens?: number
          model?: string | null
          monthly_token_cap?: number
          provider_slug?: string | null
          system_prompt?: string | null
          temperature?: number
          tokens_used_this_month?: number
          updated_at?: string
          usage_period_start?: string
        }
        Relationships: [
          {
            foreignKeyName: "gym_ai_settings_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: true
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_backup_jobs: {
        Row: {
          attempts: number
          created_at: string
          due_at: string
          gym_id: string
          last_error: string | null
          lock_token: string | null
          locked_at: string | null
          next_attempt_at: string
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          created_at?: string
          due_at: string
          gym_id: string
          last_error?: string | null
          lock_token?: string | null
          locked_at?: string | null
          next_attempt_at?: string
          status?: string
          updated_at?: string
        }
        Update: {
          attempts?: number
          created_at?: string
          due_at?: string
          gym_id?: string
          last_error?: string | null
          lock_token?: string | null
          locked_at?: string | null
          next_attempt_at?: string
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "gym_backup_jobs_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: true
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_backups: {
        Row: {
          created_at: string
          error: string | null
          gym_id: string
          id: string
          problems: string[]
          row_counts: NonNullable<Json>
          size_bytes: number | null
          status: string
          storage_path: string | null
          trigger: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          error?: string | null
          gym_id: string
          id?: string
          problems?: string[]
          row_counts?: NonNullable<Json>
          size_bytes?: number | null
          status?: string
          storage_path?: string | null
          trigger?: string
        }
        Update: {
          created_at?: string
          error?: string | null
          gym_id?: string
          id?: string
          problems?: string[]
          row_counts?: NonNullable<Json>
          size_bytes?: number | null
          status?: string
          storage_path?: string | null
          trigger?: string
        }
        Relationships: [
          {
            foreignKeyName: "gym_backups_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_member_links: {
        Row: {
          gym_id: string | null
          id: string
          is_active: boolean | null
          joined_at: string | null
          member_id: string | null
          onboarding_method: string | null
          status: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          joined_at?: string | null
          member_id?: string | null
          onboarding_method?: string | null
          status?: string | null
          user_id?: string | null
        }
        Update: {
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          joined_at?: string | null
          member_id?: string | null
          onboarding_method?: string | null
          status?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "gym_member_links_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "gym_member_links_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_payout_accounts: {
        Row: {
          account_name: string
          account_number: string
          bank_code: string
          bank_name: string
          created_at: string
          gym_id: string
          id: string
          is_active: boolean
          paystack_subaccount_code: string | null
          updated_at: string
          verified: boolean
        }
        ComputedFields: never
        Insert: {
          account_name: string
          account_number: string
          bank_code: string
          bank_name: string
          created_at?: string
          gym_id: string
          id?: string
          is_active?: boolean
          paystack_subaccount_code?: string | null
          updated_at?: string
          verified?: boolean
        }
        Update: {
          account_name?: string
          account_number?: string
          bank_code?: string
          bank_name?: string
          created_at?: string
          gym_id?: string
          id?: string
          is_active?: boolean
          paystack_subaccount_code?: string | null
          updated_at?: string
          verified?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "gym_payout_accounts_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_staff_links: {
        Row: {
          bank_account_number: string | null
          bank_name: string | null
          created_at: string
          gym_id: string
          hire_date: string | null
          id: string
          is_active: boolean | null
          joined_at: string | null
          role: Database["public"]["Enums"]["user_role"]
          salary: number | null
          salary_frequency:
            | Database["public"]["Enums"]["salary_frequency"]
            | null
          status: string | null
          terminated_at: string | null
          termination_reason: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          bank_account_number?: string | null
          bank_name?: string | null
          created_at?: string
          gym_id: string
          hire_date?: string | null
          id?: string
          is_active?: boolean | null
          joined_at?: string | null
          role: Database["public"]["Enums"]["user_role"]
          salary?: number | null
          salary_frequency?:
            | Database["public"]["Enums"]["salary_frequency"]
            | null
          status?: string | null
          terminated_at?: string | null
          termination_reason?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          bank_account_number?: string | null
          bank_name?: string | null
          created_at?: string
          gym_id?: string
          hire_date?: string | null
          id?: string
          is_active?: boolean | null
          joined_at?: string | null
          role?: Database["public"]["Enums"]["user_role"]
          salary?: number | null
          salary_frequency?:
            | Database["public"]["Enums"]["salary_frequency"]
            | null
          status?: string | null
          terminated_at?: string | null
          termination_reason?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "gym_staff_links_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "gym_staff_links_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_whatsapp_settings: {
        Row: {
          ai_enabled: boolean
          app_home_url: string | null
          created_at: string
          enabled: boolean
          gym_id: string
          qr_checkin_enabled: boolean
          qr_rotating: boolean
          support_phone: string | null
          updated_at: string
          welcome_message: string | null
        }
        ComputedFields: never
        Insert: {
          ai_enabled?: boolean
          app_home_url?: string | null
          created_at?: string
          enabled?: boolean
          gym_id: string
          qr_checkin_enabled?: boolean
          qr_rotating?: boolean
          support_phone?: string | null
          updated_at?: string
          welcome_message?: string | null
        }
        Update: {
          ai_enabled?: boolean
          app_home_url?: string | null
          created_at?: string
          enabled?: boolean
          gym_id?: string
          qr_checkin_enabled?: boolean
          qr_rotating?: boolean
          support_phone?: string | null
          updated_at?: string
          welcome_message?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "gym_whatsapp_settings_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: true
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      gym_zones: {
        Row: {
          blurb: string | null
          created_at: string
          gym_id: string
          id: string
          name: string
          photo_path: string | null
          sort_order: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          blurb?: string | null
          created_at?: string
          gym_id: string
          id?: string
          name: string
          photo_path?: string | null
          sort_order?: number
          updated_at?: string
        }
        Update: {
          blurb?: string | null
          created_at?: string
          gym_id?: string
          id?: string
          name?: string
          photo_path?: string | null
          sort_order?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "gym_zones_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      gyms: {
        Row: {
          accent_color: string | null
          accent_ink: string | null
          account_name: string | null
          account_number: string | null
          address: string | null
          amenities: string[]
          backup_email: boolean
          backup_frequency: string
          backup_last_run_at: string | null
          bank_code: string | null
          bank_name: string | null
          brand_color: string | null
          cac_certificate_path: string | null
          cac_number: string | null
          capacity: number | null
          city: string | null
          country: string | null
          created_at: string | null
          currency: string | null
          day_pass_price: number | null
          description: string | null
          email: string | null
          gallery_urls: string[]
          hero_image_url: string | null
          id: string
          instagram_posts: string[] | null
          instructor_revenue_share_pct: number
          integrations: Json | null
          joining_fee: number | null
          landing_content: string | null
          landing_enabled: boolean
          legacy_full_access: boolean
          logo_url: string | null
          max_members: number | null
          member_code: string
          member_freeze_enabled: boolean
          name: string
          notif_class_reminders: boolean
          notif_membership_updates: boolean
          notif_payment_receipts: boolean
          notif_renewal_nudges: boolean
          payout_name_match_override: boolean
          payouts_locked: boolean
          paystack_customer_code: string | null
          paystack_subaccount_code: string | null
          paystack_subscription_code: string | null
          paystack_sync_checked_at: string | null
          paystack_sync_error: string | null
          phone: string | null
          platform_commission_fixed_amount: number
          platform_commission_mode: string
          platform_commission_pct: number
          slug: string
          social_links: NonNullable<Json>
          state: string | null
          status: string | null
          subscription_billing_cycle: string | null
          subscription_current_period_end: string | null
          subscription_plan: string | null
          subscription_status: string | null
          tagline: string | null
          timezone: string | null
          trial_ends_at: string | null
          two_factor_required: boolean
          updated_at: string | null
          website: string | null
        }
        ComputedFields: never
        Insert: {
          accent_color?: string | null
          accent_ink?: string | null
          account_name?: string | null
          account_number?: string | null
          address?: string | null
          amenities?: string[]
          backup_email?: boolean
          backup_frequency?: string
          backup_last_run_at?: string | null
          bank_code?: string | null
          bank_name?: string | null
          brand_color?: string | null
          cac_certificate_path?: string | null
          cac_number?: string | null
          capacity?: number | null
          city?: string | null
          country?: string | null
          created_at?: string | null
          currency?: string | null
          day_pass_price?: number | null
          description?: string | null
          email?: string | null
          gallery_urls?: string[]
          hero_image_url?: string | null
          id?: string
          instagram_posts?: string[] | null
          instructor_revenue_share_pct?: number
          integrations?: Json | null
          joining_fee?: number | null
          landing_content?: string | null
          landing_enabled?: boolean
          legacy_full_access?: boolean
          logo_url?: string | null
          max_members?: number | null
          member_code?: string
          member_freeze_enabled?: boolean
          name: string
          notif_class_reminders?: boolean
          notif_membership_updates?: boolean
          notif_payment_receipts?: boolean
          notif_renewal_nudges?: boolean
          payout_name_match_override?: boolean
          payouts_locked?: boolean
          paystack_customer_code?: string | null
          paystack_subaccount_code?: string | null
          paystack_subscription_code?: string | null
          paystack_sync_checked_at?: string | null
          paystack_sync_error?: string | null
          phone?: string | null
          platform_commission_fixed_amount?: number
          platform_commission_mode?: string
          platform_commission_pct?: number
          slug: string
          social_links?: NonNullable<Json>
          state?: string | null
          status?: string | null
          subscription_billing_cycle?: string | null
          subscription_current_period_end?: string | null
          subscription_plan?: string | null
          subscription_status?: string | null
          tagline?: string | null
          timezone?: string | null
          trial_ends_at?: string | null
          two_factor_required?: boolean
          updated_at?: string | null
          website?: string | null
        }
        Update: {
          accent_color?: string | null
          accent_ink?: string | null
          account_name?: string | null
          account_number?: string | null
          address?: string | null
          amenities?: string[]
          backup_email?: boolean
          backup_frequency?: string
          backup_last_run_at?: string | null
          bank_code?: string | null
          bank_name?: string | null
          brand_color?: string | null
          cac_certificate_path?: string | null
          cac_number?: string | null
          capacity?: number | null
          city?: string | null
          country?: string | null
          created_at?: string | null
          currency?: string | null
          day_pass_price?: number | null
          description?: string | null
          email?: string | null
          gallery_urls?: string[]
          hero_image_url?: string | null
          id?: string
          instagram_posts?: string[] | null
          instructor_revenue_share_pct?: number
          integrations?: Json | null
          joining_fee?: number | null
          landing_content?: string | null
          landing_enabled?: boolean
          legacy_full_access?: boolean
          logo_url?: string | null
          max_members?: number | null
          member_code?: string
          member_freeze_enabled?: boolean
          name?: string
          notif_class_reminders?: boolean
          notif_membership_updates?: boolean
          notif_payment_receipts?: boolean
          notif_renewal_nudges?: boolean
          payout_name_match_override?: boolean
          payouts_locked?: boolean
          paystack_customer_code?: string | null
          paystack_subaccount_code?: string | null
          paystack_subscription_code?: string | null
          paystack_sync_checked_at?: string | null
          paystack_sync_error?: string | null
          phone?: string | null
          platform_commission_fixed_amount?: number
          platform_commission_mode?: string
          platform_commission_pct?: number
          slug?: string
          social_links?: NonNullable<Json>
          state?: string | null
          status?: string | null
          subscription_billing_cycle?: string | null
          subscription_current_period_end?: string | null
          subscription_plan?: string | null
          subscription_status?: string | null
          tagline?: string | null
          timezone?: string | null
          trial_ends_at?: string | null
          two_factor_required?: boolean
          updated_at?: string | null
          website?: string | null
        }
        Relationships: []
      }
      instructor_bank_details: {
        Row: {
          account_name: string
          account_number: string
          bank_code: string
          bank_name: string
          created_at: string
          instructor_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          account_name: string
          account_number: string
          bank_code: string
          bank_name: string
          created_at?: string
          instructor_id: string
          updated_at?: string
        }
        Update: {
          account_name?: string
          account_number?: string
          bank_code?: string
          bank_name?: string
          created_at?: string
          instructor_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      instructor_payouts: {
        Row: {
          account_name: string | null
          account_number: string | null
          amount: number
          bank_code: string | null
          bank_name: string | null
          created_at: string
          gym_id: string
          id: string
          instructor_id: string
          notes: string | null
          paystack_recipient_code: string | null
          paystack_transfer_code: string | null
          paystack_transfer_reference: string | null
          processed_at: string | null
          processed_by: string | null
          requested_at: string
          status: string
        }
        ComputedFields: never
        Insert: {
          account_name?: string | null
          account_number?: string | null
          amount: number
          bank_code?: string | null
          bank_name?: string | null
          created_at?: string
          gym_id: string
          id?: string
          instructor_id: string
          notes?: string | null
          paystack_recipient_code?: string | null
          paystack_transfer_code?: string | null
          paystack_transfer_reference?: string | null
          processed_at?: string | null
          processed_by?: string | null
          requested_at?: string
          status?: string
        }
        Update: {
          account_name?: string | null
          account_number?: string | null
          amount?: number
          bank_code?: string | null
          bank_name?: string | null
          created_at?: string
          gym_id?: string
          id?: string
          instructor_id?: string
          notes?: string | null
          paystack_recipient_code?: string | null
          paystack_transfer_code?: string | null
          paystack_transfer_reference?: string | null
          processed_at?: string | null
          processed_by?: string | null
          requested_at?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "instructor_payouts_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_payouts_instructor_id_fkey"
            columns: ["instructor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_payouts_processed_by_fkey"
            columns: ["processed_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      instructor_pricing: {
        Row: {
          billing_period: string | null
          created_at: string
          currency: string | null
          duration_days: number
          features: Json | null
          gym_id: string
          id: string
          instructor_id: string
          is_active: boolean | null
          plan_name: string | null
          price: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          billing_period?: string | null
          created_at?: string
          currency?: string | null
          duration_days: number
          features?: Json | null
          gym_id: string
          id?: string
          instructor_id: string
          is_active?: boolean | null
          plan_name?: string | null
          price: number
          updated_at?: string
        }
        Update: {
          billing_period?: string | null
          created_at?: string
          currency?: string | null
          duration_days?: number
          features?: Json | null
          gym_id?: string
          id?: string
          instructor_id?: string
          is_active?: boolean | null
          plan_name?: string | null
          price?: number
          updated_at?: string
        }
        Relationships: []
      }
      instructor_sessions: {
        Row: {
          created_at: string
          duration_minutes: number
          gym_id: string
          id: string
          instructor_id: string
          marked_at: string | null
          member_id: string
          notes: string | null
          scheduled_at: string
          status: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          duration_minutes?: number
          gym_id: string
          id?: string
          instructor_id: string
          marked_at?: string | null
          member_id: string
          notes?: string | null
          scheduled_at: string
          status?: string
        }
        Update: {
          created_at?: string
          duration_minutes?: number
          gym_id?: string
          id?: string
          instructor_id?: string
          marked_at?: string | null
          member_id?: string
          notes?: string | null
          scheduled_at?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "instructor_sessions_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_sessions_instructor_id_fkey"
            columns: ["instructor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_sessions_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      instructor_subscriptions: {
        Row: {
          amount_paid: number | null
          auto_renew: boolean
          created_at: string | null
          end_date: string | null
          gym_id: string
          id: string
          instructor_id: string
          member_id: string | null
          payment_reference: string | null
          plan_id: string | null
          start_date: string | null
          status: string | null
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          amount_paid?: number | null
          auto_renew?: boolean
          created_at?: string | null
          end_date?: string | null
          gym_id: string
          id?: string
          instructor_id: string
          member_id?: string | null
          payment_reference?: string | null
          plan_id?: string | null
          start_date?: string | null
          status?: string | null
          updated_at?: string | null
        }
        Update: {
          amount_paid?: number | null
          auto_renew?: boolean
          created_at?: string | null
          end_date?: string | null
          gym_id?: string
          id?: string
          instructor_id?: string
          member_id?: string | null
          payment_reference?: string | null
          plan_id?: string | null
          start_date?: string | null
          status?: string | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "instructor_subscriptions_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_subscriptions_instructor_id_fkey"
            columns: ["instructor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_subscriptions_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "instructor_subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      member_auto_renewal_intents: {
        Row: {
          authorization_url: string | null
          created_at: string
          gym_id: string
          initialization_error: string | null
          member_id: string
          plan_id: string
          reference: string
          state: string
          subscription_code: string | null
          trainer_addon: boolean
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          authorization_url?: string | null
          created_at?: string
          gym_id: string
          initialization_error?: string | null
          member_id: string
          plan_id: string
          reference: string
          state: string
          subscription_code?: string | null
          trainer_addon: boolean
          updated_at?: string
        }
        Update: {
          authorization_url?: string | null
          created_at?: string
          gym_id?: string
          initialization_error?: string | null
          member_id?: string
          plan_id?: string
          reference?: string
          state?: string
          subscription_code?: string | null
          trainer_addon?: boolean
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "member_auto_renewal_intents_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_auto_renewal_intents_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_auto_renewal_intents_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_auto_renewal_intents_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_auto_renewal_intents_reference_fkey"
            columns: ["reference"]
            isOneToOne: true
            referencedRelation: "member_payment_checkouts"
            referencedColumns: ["reference"]
          },
        ]
      }
      member_payment_checkouts: {
        Row: {
          amount_kobo: number
          created_at: string
          currency: string
          duration_days: number | null
          duration_months: number | null
          fulfilled_at: string | null
          gym_id: string
          member_id: string
          plan_id: string
          provider_plan_code: string | null
          reference: string
          trainer_addon: boolean
          trainer_addon_price_kobo: number
        }
        ComputedFields: never
        Insert: {
          amount_kobo: number
          created_at?: string
          currency?: string
          duration_days?: number | null
          duration_months?: number | null
          fulfilled_at?: string | null
          gym_id: string
          member_id: string
          plan_id: string
          provider_plan_code?: string | null
          reference: string
          trainer_addon?: boolean
          trainer_addon_price_kobo: number
        }
        Update: {
          amount_kobo?: number
          created_at?: string
          currency?: string
          duration_days?: number | null
          duration_months?: number | null
          fulfilled_at?: string | null
          gym_id?: string
          member_id?: string
          plan_id?: string
          provider_plan_code?: string | null
          reference?: string
          trainer_addon?: boolean
          trainer_addon_price_kobo?: number
        }
        Relationships: [
          {
            foreignKeyName: "member_payment_checkouts_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_payment_checkouts_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_payment_checkouts_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_payment_checkouts_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      member_subscriptions: {
        Row: {
          auto_debit_enabled: boolean | null
          created_at: string | null
          end_date: string
          gym_id: string
          id: string
          member_id: string
          pause_end: string | null
          pause_reason: string | null
          pause_start: string | null
          paused_at: string | null
          payment_method: string | null
          paystack_customer_code: string | null
          paystack_email_token: string | null
          paystack_subscription_code: string | null
          plan_id: string | null
          start_date: string
          status: string | null
          trainer_addon: boolean
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          auto_debit_enabled?: boolean | null
          created_at?: string | null
          end_date: string
          gym_id: string
          id?: string
          member_id: string
          pause_end?: string | null
          pause_reason?: string | null
          pause_start?: string | null
          paused_at?: string | null
          payment_method?: string | null
          paystack_customer_code?: string | null
          paystack_email_token?: string | null
          paystack_subscription_code?: string | null
          plan_id?: string | null
          start_date?: string
          status?: string | null
          trainer_addon?: boolean
          updated_at?: string | null
        }
        Update: {
          auto_debit_enabled?: boolean | null
          created_at?: string | null
          end_date?: string
          gym_id?: string
          id?: string
          member_id?: string
          pause_end?: string | null
          pause_reason?: string | null
          pause_start?: string | null
          paused_at?: string | null
          payment_method?: string | null
          paystack_customer_code?: string | null
          paystack_email_token?: string | null
          paystack_subscription_code?: string | null
          plan_id?: string | null
          start_date?: string
          status?: string | null
          trainer_addon?: boolean
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "member_subscriptions_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_subscriptions_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "member_subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      membership_plans: {
        Row: {
          created_at: string | null
          currency: string | null
          description: string | null
          duration_days: number | null
          duration_months: number
          features: Json | null
          gym_id: string | null
          id: string
          is_active: boolean | null
          name: string
          paystack_plan_code: string | null
          paystack_plan_code_trainer: string | null
          price: number
          trainer_addon_enabled: boolean
          trainer_addon_price: number
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          currency?: string | null
          description?: string | null
          duration_days?: number | null
          duration_months: number
          features?: Json | null
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          name: string
          paystack_plan_code?: string | null
          paystack_plan_code_trainer?: string | null
          price: number
          trainer_addon_enabled?: boolean
          trainer_addon_price?: number
          updated_at?: string | null
        }
        Update: {
          created_at?: string | null
          currency?: string | null
          description?: string | null
          duration_days?: number | null
          duration_months?: number
          features?: Json | null
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          name?: string
          paystack_plan_code?: string | null
          paystack_plan_code_trainer?: string | null
          price?: number
          trainer_addon_enabled?: boolean
          trainer_addon_price?: number
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "membership_plans_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      memberships: {
        Row: {
          auto_debit_enabled: boolean | null
          auto_renew: boolean | null
          created_at: string | null
          end_date: string
          gym_id: string | null
          id: string
          member_id: string | null
          pause_end: string | null
          pause_reason: string | null
          pause_start: string | null
          paused_at: string | null
          payment_method: string | null
          plan_id: string | null
          start_date: string
          status: string | null
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          auto_debit_enabled?: boolean | null
          auto_renew?: boolean | null
          created_at?: string | null
          end_date: string
          gym_id?: string | null
          id?: string
          member_id?: string | null
          pause_end?: string | null
          pause_reason?: string | null
          pause_start?: string | null
          paused_at?: string | null
          payment_method?: string | null
          plan_id?: string | null
          start_date: string
          status?: string | null
          updated_at?: string | null
        }
        Update: {
          auto_debit_enabled?: boolean | null
          auto_renew?: boolean | null
          created_at?: string | null
          end_date?: string
          gym_id?: string | null
          id?: string
          member_id?: string | null
          pause_end?: string | null
          pause_reason?: string | null
          pause_start?: string | null
          paused_at?: string | null
          payment_method?: string | null
          plan_id?: string | null
          start_date?: string
          status?: string | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "memberships_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "memberships_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "memberships_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "memberships_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      notifications: {
        Row: {
          body: string | null
          channel: string | null
          created_at: string | null
          gym_id: string | null
          id: string
          is_read: boolean | null
          metadata: Json | null
          read_at: string | null
          sent_at: string | null
          title: string
          type: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          body?: string | null
          channel?: string | null
          created_at?: string | null
          gym_id?: string | null
          id?: string
          is_read?: boolean | null
          metadata?: Json | null
          read_at?: string | null
          sent_at?: string | null
          title: string
          type?: string | null
          user_id?: string | null
        }
        Update: {
          body?: string | null
          channel?: string | null
          created_at?: string | null
          gym_id?: string | null
          id?: string
          is_read?: boolean | null
          metadata?: Json | null
          read_at?: string | null
          sent_at?: string | null
          title?: string
          type?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "notifications_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      operational_incidents: {
        Row: {
          attempts: number
          context: NonNullable<Json>
          dedupe_key: string
          error: string
          first_seen_at: string
          id: string
          kind: string
          last_seen_at: string
          reference: string | null
          resolved_at: string | null
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          context?: NonNullable<Json>
          dedupe_key: string
          error: string
          first_seen_at?: string
          id?: string
          kind: string
          last_seen_at?: string
          reference?: string | null
          resolved_at?: string | null
        }
        Update: {
          attempts?: number
          context?: NonNullable<Json>
          dedupe_key?: string
          error?: string
          first_seen_at?: string
          id?: string
          kind?: string
          last_seen_at?: string
          reference?: string | null
          resolved_at?: string | null
        }
        Relationships: []
      }
      operational_job_state: {
        Row: {
          consecutive_failures: number
          cursor: NonNullable<Json>
          job_name: string
          last_error: string | null
          last_heartbeat_at: string | null
          last_started_at: string | null
          last_succeeded_at: string | null
          updated_at: string
          watermark: string | null
        }
        ComputedFields: never
        Insert: {
          consecutive_failures?: number
          cursor?: NonNullable<Json>
          job_name: string
          last_error?: string | null
          last_heartbeat_at?: string | null
          last_started_at?: string | null
          last_succeeded_at?: string | null
          updated_at?: string
          watermark?: string | null
        }
        Update: {
          consecutive_failures?: number
          cursor?: NonNullable<Json>
          job_name?: string
          last_error?: string | null
          last_heartbeat_at?: string | null
          last_started_at?: string | null
          last_succeeded_at?: string | null
          updated_at?: string
          watermark?: string | null
        }
        Relationships: []
      }
      payment_coverage_allocations: {
        Row: {
          amount_kobo: number
          coverage_end: string
          coverage_start: string
          created_at: string
          gym_id: string
          member_id: string
          original_end: string
          original_start: string
          payment_id: string
          revoked_at: string | null
          revoked_days: number
          subscription_id: string
          with_trainer: boolean
        }
        ComputedFields: never
        Insert: {
          amount_kobo: number
          coverage_end: string
          coverage_start: string
          created_at?: string
          gym_id: string
          member_id: string
          original_end: string
          original_start: string
          payment_id: string
          revoked_at?: string | null
          revoked_days?: number
          subscription_id: string
          with_trainer?: boolean
        }
        Update: {
          amount_kobo?: number
          coverage_end?: string
          coverage_start?: string
          created_at?: string
          gym_id?: string
          member_id?: string
          original_end?: string
          original_start?: string
          payment_id?: string
          revoked_at?: string | null
          revoked_days?: number
          subscription_id?: string
          with_trainer?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "payment_coverage_allocations_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_coverage_allocations_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_coverage_allocations_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: true
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_coverage_allocations_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "member_subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_refund_events: {
        Row: {
          alias_key: string | null
          amount_kobo: number | null
          applied_at: string | null
          currency: string
          event_key: string
          event_name: string
          is_full_dispute: boolean
          policy: string
          received_at: string
          reference: string
          result: Json | null
        }
        ComputedFields: never
        Insert: {
          alias_key?: string | null
          amount_kobo?: number | null
          applied_at?: string | null
          currency: string
          event_key: string
          event_name: string
          is_full_dispute?: boolean
          policy?: string
          received_at?: string
          reference: string
          result?: Json | null
        }
        Update: {
          alias_key?: string | null
          amount_kobo?: number | null
          applied_at?: string | null
          currency?: string
          event_key?: string
          event_name?: string
          is_full_dispute?: boolean
          policy?: string
          received_at?: string
          reference?: string
          result?: Json | null
        }
        Relationships: []
      }
      payment_webhook_jobs: {
        Row: {
          attempts: number
          body_hash: string
          completed_at: string | null
          event_name: string
          last_error: string | null
          lock_token: string | null
          locked_at: string | null
          next_attempt_at: string
          payload_ciphertext: string
          received_at: string
          reference: string | null
          source: string
          status: string
          updated_at: string
          verification_method: string
          verified_at: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          body_hash: string
          completed_at?: string | null
          event_name: string
          last_error?: string | null
          lock_token?: string | null
          locked_at?: string | null
          next_attempt_at?: string
          payload_ciphertext: string
          received_at?: string
          reference?: string | null
          source?: string
          status?: string
          updated_at?: string
          verification_method: string
          verified_at: string
        }
        Update: {
          attempts?: number
          body_hash?: string
          completed_at?: string | null
          event_name?: string
          last_error?: string | null
          lock_token?: string | null
          locked_at?: string | null
          next_attempt_at?: string
          payload_ciphertext?: string
          received_at?: string
          reference?: string | null
          source?: string
          status?: string
          updated_at?: string
          verification_method?: string
          verified_at?: string
        }
        Relationships: []
      }
      payments: {
        Row: {
          amount: number
          created_at: string | null
          currency: string | null
          gym_id: string | null
          id: string
          member_id: string | null
          metadata: Json | null
          payment_date: string | null
          payment_method: string | null
          payment_status: string | null
          paystack_authorization_code: string | null
          paystack_reference: string | null
          plan_id: string | null
          platform_commission_amount: number | null
          platform_commission_basis: string | null
          platform_commission_pct: number | null
          platform_settlement: string | null
          refunded_amount: number
          status: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string | null
          currency?: string | null
          gym_id?: string | null
          id?: string
          member_id?: string | null
          metadata?: Json | null
          payment_date?: string | null
          payment_method?: string | null
          payment_status?: string | null
          paystack_authorization_code?: string | null
          paystack_reference?: string | null
          plan_id?: string | null
          platform_commission_amount?: number | null
          platform_commission_basis?: string | null
          platform_commission_pct?: number | null
          platform_settlement?: string | null
          refunded_amount?: number
          status?: string | null
        }
        Update: {
          amount?: number
          created_at?: string | null
          currency?: string | null
          gym_id?: string | null
          id?: string
          member_id?: string | null
          metadata?: Json | null
          payment_date?: string | null
          payment_method?: string | null
          payment_status?: string | null
          paystack_authorization_code?: string | null
          paystack_reference?: string | null
          plan_id?: string | null
          platform_commission_amount?: number | null
          platform_commission_basis?: string | null
          platform_commission_pct?: number | null
          platform_settlement?: string | null
          refunded_amount?: number
          status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "payments_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      payout_change_requests: {
        Row: {
          account_name: string
          account_number: string
          allow_name_mismatch: boolean
          bank_code: string
          bank_name: string
          created_at: string
          gym_id: string
          id: string
          name_matches: boolean
          reject_reason: string | null
          requested_by: string
          reviewed_at: string | null
          reviewed_by: string | null
          status: string
        }
        ComputedFields: never
        Insert: {
          account_name: string
          account_number: string
          allow_name_mismatch?: boolean
          bank_code: string
          bank_name: string
          created_at?: string
          gym_id: string
          id?: string
          name_matches: boolean
          reject_reason?: string | null
          requested_by: string
          reviewed_at?: string | null
          reviewed_by?: string | null
          status?: string
        }
        Update: {
          account_name?: string
          account_number?: string
          allow_name_mismatch?: boolean
          bank_code?: string
          bank_name?: string
          created_at?: string
          gym_id?: string
          id?: string
          name_matches?: boolean
          reject_reason?: string | null
          requested_by?: string
          reviewed_at?: string | null
          reviewed_by?: string | null
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "payout_change_requests_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payout_change_requests_requested_by_fkey"
            columns: ["requested_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payout_change_requests_reviewed_by_fkey"
            columns: ["reviewed_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      paystack_reconciliation_refs: {
        Row: {
          observed_at: string
          paid_at: string | null
          reference: string
        }
        ComputedFields: never
        Insert: {
          observed_at?: string
          paid_at?: string | null
          reference: string
        }
        Update: {
          observed_at?: string
          paid_at?: string | null
          reference?: string
        }
        Relationships: []
      }
      platform_admins: {
        Row: {
          created_at: string
          email: string
          id: string
          is_active: boolean
          name: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email: string
          id?: string
          is_active?: boolean
          name: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          email?: string
          id?: string
          is_active?: boolean
          name?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      platform_payment_coverage: {
        Row: {
          amount_kobo: number
          billing_cycle: string
          coverage_end: string
          coverage_start: string
          created_at: string
          gym_id: string
          original_end: string
          original_start: string
          payment_id: string
          plan: string
          revoked_at: string | null
          revoked_days: number
          revoked_seconds: number
          subscription_code: string | null
          superseded_retired_at: string | null
          superseded_subscription_code: string | null
        }
        ComputedFields: never
        Insert: {
          amount_kobo: number
          billing_cycle: string
          coverage_end: string
          coverage_start: string
          created_at?: string
          gym_id: string
          original_end: string
          original_start: string
          payment_id: string
          plan: string
          revoked_at?: string | null
          revoked_days?: number
          revoked_seconds?: number
          subscription_code?: string | null
          superseded_retired_at?: string | null
          superseded_subscription_code?: string | null
        }
        Update: {
          amount_kobo?: number
          billing_cycle?: string
          coverage_end?: string
          coverage_start?: string
          created_at?: string
          gym_id?: string
          original_end?: string
          original_start?: string
          payment_id?: string
          plan?: string
          revoked_at?: string | null
          revoked_days?: number
          revoked_seconds?: number
          subscription_code?: string | null
          superseded_retired_at?: string | null
          superseded_subscription_code?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "platform_payment_coverage_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "platform_payment_coverage_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: true
            referencedRelation: "platform_payments"
            referencedColumns: ["id"]
          },
        ]
      }
      platform_payments: {
        Row: {
          amount: number
          billing_period_end: string
          billing_period_start: string
          created_at: string
          currency: string | null
          gym_id: string
          id: string
          payment_status: Database["public"]["Enums"]["payment_status"]
          paystack_reference: string | null
          plan: string | null
          refunded_amount: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount?: number
          billing_period_end: string
          billing_period_start: string
          created_at?: string
          currency?: string | null
          gym_id: string
          id?: string
          payment_status?: Database["public"]["Enums"]["payment_status"]
          paystack_reference?: string | null
          plan?: string | null
          refunded_amount?: number
          updated_at?: string
        }
        Update: {
          amount?: number
          billing_period_end?: string
          billing_period_start?: string
          created_at?: string
          currency?: string | null
          gym_id?: string
          id?: string
          payment_status?: Database["public"]["Enums"]["payment_status"]
          paystack_reference?: string | null
          plan?: string | null
          refunded_amount?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "platform_payments_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      platform_settings: {
        Row: {
          default_commission_pct: number
          default_trial_days: number
          id: boolean
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          default_commission_pct?: number
          default_trial_days?: number
          id?: boolean
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          default_commission_pct?: number
          default_trial_days?: number
          id?: boolean
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: []
      }
      profile_health_note_audit: {
        Row: {
          action: string
          actor_id: string | null
          created_at: string
          gym_id: string
          id: number
          member_id: string
          note_length: number
          reason: string | null
          source: string
        }
        ComputedFields: never
        Insert: {
          action: string
          actor_id?: string | null
          created_at?: string
          gym_id: string
          id?: never
          member_id: string
          note_length: number
          reason?: string | null
          source: string
        }
        Update: {
          action?: string
          actor_id?: string | null
          created_at?: string
          gym_id?: string
          id?: never
          member_id?: string
          note_length?: number
          reason?: string | null
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "profile_health_note_audit_actor_id_fkey"
            columns: ["actor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "profile_health_note_audit_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "profile_health_note_audit_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      profile_health_notes: {
        Row: {
          member_id: string
          notes: string | null
          update_source: string
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          member_id: string
          notes?: string | null
          update_source?: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          member_id?: string
          notes?: string | null
          update_source?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "profile_health_notes_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: true
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "profile_health_notes_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      profiles: {
        Row: {
          address: string | null
          availability: Json | null
          avatar_url: string | null
          bio: string | null
          certifications: string | null
          created_at: string | null
          date_of_birth: string | null
          email: string | null
          emergency_contact_name: string | null
          emergency_contact_phone: string | null
          first_name: string | null
          full_name: string | null
          gender: string | null
          gym_id: string | null
          health_notes: string | null
          id: string
          is_active: boolean | null
          last_name: string | null
          member_id: string | null
          nok_address: string | null
          nok_name: string | null
          nok_phone: string | null
          nok_relationship: string | null
          notification_email: boolean
          notification_whatsapp: boolean
          phone: string | null
          photo_url: string | null
          role: string | null
          specialisation: string | null
          updated_at: string | null
          user_id: string
          waiver_signature: string | null
          waiver_signed_at: string | null
        }
        ComputedFields: never
        Insert: {
          address?: string | null
          availability?: Json | null
          avatar_url?: string | null
          bio?: string | null
          certifications?: string | null
          created_at?: string | null
          date_of_birth?: string | null
          email?: string | null
          emergency_contact_name?: string | null
          emergency_contact_phone?: string | null
          first_name?: string | null
          full_name?: never
          gender?: string | null
          gym_id?: string | null
          health_notes?: string | null
          id: string
          is_active?: boolean | null
          last_name?: string | null
          member_id?: never
          nok_address?: string | null
          nok_name?: string | null
          nok_phone?: string | null
          nok_relationship?: string | null
          notification_email?: boolean
          notification_whatsapp?: boolean
          phone?: string | null
          photo_url?: string | null
          role?: string | null
          specialisation?: string | null
          updated_at?: string | null
          user_id: string
          waiver_signature?: string | null
          waiver_signed_at?: string | null
        }
        Update: {
          address?: string | null
          availability?: Json | null
          avatar_url?: string | null
          bio?: string | null
          certifications?: string | null
          created_at?: string | null
          date_of_birth?: string | null
          email?: string | null
          emergency_contact_name?: string | null
          emergency_contact_phone?: string | null
          first_name?: string | null
          full_name?: never
          gender?: string | null
          gym_id?: string | null
          health_notes?: string | null
          id?: string
          is_active?: boolean | null
          last_name?: string | null
          member_id?: never
          nok_address?: string | null
          nok_name?: string | null
          nok_phone?: string | null
          nok_relationship?: string | null
          notification_email?: boolean
          notification_whatsapp?: boolean
          phone?: string | null
          photo_url?: string | null
          role?: string | null
          specialisation?: string | null
          updated_at?: string | null
          user_id?: string
          waiver_signature?: string | null
          waiver_signed_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "profiles_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      rate_limits: {
        Row: {
          count: number
          key: string
          window_start: string
        }
        ComputedFields: never
        Insert: {
          count?: number
          key: string
          window_start?: string
        }
        Update: {
          count?: number
          key?: string
          window_start?: string
        }
        Relationships: []
      }
      reminder_logs: {
        Row: {
          action: string
          channel: string
          created_at: string | null
          failed_count: number
          gym_id: string | null
          id: string
          message_preview: string | null
          recipient_count: number
          sent_count: number
        }
        ComputedFields: never
        Insert: {
          action: string
          channel?: string
          created_at?: string | null
          failed_count?: number
          gym_id?: string | null
          id?: string
          message_preview?: string | null
          recipient_count?: number
          sent_count?: number
        }
        Update: {
          action?: string
          channel?: string
          created_at?: string | null
          failed_count?: number
          gym_id?: string | null
          id?: string
          message_preview?: string | null
          recipient_count?: number
          sent_count?: number
        }
        Relationships: []
      }
      reminders: {
        Row: {
          channel: string
          created_at: string | null
          days_before: number | null
          gym_id: string | null
          id: string
          is_active: boolean | null
          schedule: string | null
          template: string | null
          type: string
        }
        ComputedFields: never
        Insert: {
          channel: string
          created_at?: string | null
          days_before?: number | null
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          schedule?: string | null
          template?: string | null
          type: string
        }
        Update: {
          channel?: string
          created_at?: string | null
          days_before?: number | null
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          schedule?: string | null
          template?: string | null
          type?: string
        }
        Relationships: [
          {
            foreignKeyName: "reminders_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      salary_payments: {
        Row: {
          amount: number
          created_at: string
          gym_id: string
          id: string
          notes: string | null
          paid_by: string | null
          payment_date: string
          payment_method: string | null
          payment_period: string | null
          period_end: string | null
          period_start: string | null
          staff_id: string | null
          staff_link_id: string
          status: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          gym_id: string
          id?: string
          notes?: string | null
          paid_by?: string | null
          payment_date: string
          payment_method?: string | null
          payment_period?: string | null
          period_end?: string | null
          period_start?: string | null
          staff_id?: string | null
          staff_link_id: string
          status?: string | null
        }
        Update: {
          amount?: number
          created_at?: string
          gym_id?: string
          id?: string
          notes?: string | null
          paid_by?: string | null
          payment_date?: string
          payment_method?: string | null
          payment_period?: string | null
          period_end?: string | null
          period_start?: string | null
          staff_id?: string | null
          staff_link_id?: string
          status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "salary_payments_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "salary_payments_staff_id_fkey"
            columns: ["staff_id"]
            isOneToOne: false
            referencedRelation: "staff"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "salary_payments_staff_link_id_fkey"
            columns: ["staff_link_id"]
            isOneToOne: false
            referencedRelation: "gym_staff_links"
            referencedColumns: ["id"]
          },
        ]
      }
      saved_cards: {
        Row: {
          authorization_code: string
          bank: string | null
          brand: string | null
          card_type: string | null
          created_at: string | null
          email: string | null
          exp_month: string | null
          exp_year: string | null
          expiry_month: number | null
          expiry_year: number | null
          gym_id: string
          id: string
          is_active: boolean | null
          is_default: boolean | null
          last4: string | null
          member_id: string
          paystack_authorization_code: string | null
          reusable: boolean | null
        }
        ComputedFields: never
        Insert: {
          authorization_code: string
          bank?: string | null
          brand?: string | null
          card_type?: string | null
          created_at?: string | null
          email?: string | null
          exp_month?: string | null
          exp_year?: string | null
          expiry_month?: number | null
          expiry_year?: number | null
          gym_id: string
          id?: string
          is_active?: boolean | null
          is_default?: boolean | null
          last4?: string | null
          member_id: string
          paystack_authorization_code?: string | null
          reusable?: boolean | null
        }
        Update: {
          authorization_code?: string
          bank?: string | null
          brand?: string | null
          card_type?: string | null
          created_at?: string | null
          email?: string | null
          exp_month?: string | null
          exp_year?: string | null
          expiry_month?: number | null
          expiry_year?: number | null
          gym_id?: string
          id?: string
          is_active?: boolean | null
          is_default?: boolean | null
          last4?: string | null
          member_id?: string
          paystack_authorization_code?: string | null
          reusable?: boolean | null
        }
        Relationships: [
          {
            foreignKeyName: "saved_cards_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "saved_cards_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      staff: {
        Row: {
          created_at: string | null
          gym_id: string | null
          hire_date: string | null
          id: string
          is_active: boolean | null
          profile_id: string | null
          role: string
          salary: number | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          gym_id?: string | null
          hire_date?: string | null
          id?: string
          is_active?: boolean | null
          profile_id?: string | null
          role: string
          salary?: number | null
          user_id?: string | null
        }
        Update: {
          created_at?: string | null
          gym_id?: string | null
          hire_date?: string | null
          id?: string
          is_active?: boolean | null
          profile_id?: string | null
          role?: string
          salary?: number | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "staff_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      staff_financial_operations: {
        Row: {
          actor_id: string
          amount_kobo: number
          created_at: string
          extend_membership: boolean
          gym_id: string
          member_id: string
          method: string
          new_values: NonNullable<Json>
          old_values: Json | null
          operation_id: string
          payment_id: string
          plan_id: string | null
          reason: string
          receipt_number: string
          with_trainer: boolean
        }
        ComputedFields: never
        Insert: {
          actor_id: string
          amount_kobo: number
          created_at?: string
          extend_membership: boolean
          gym_id: string
          member_id: string
          method: string
          new_values: NonNullable<Json>
          old_values?: Json | null
          operation_id: string
          payment_id: string
          plan_id?: string | null
          reason: string
          receipt_number: string
          with_trainer?: boolean
        }
        Update: {
          actor_id?: string
          amount_kobo?: number
          created_at?: string
          extend_membership?: boolean
          gym_id?: string
          member_id?: string
          method?: string
          new_values?: NonNullable<Json>
          old_values?: Json | null
          operation_id?: string
          payment_id?: string
          plan_id?: string | null
          reason?: string
          receipt_number?: string
          with_trainer?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "staff_financial_operations_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_financial_operations_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_financial_operations_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_financial_operations_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "membership_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_financial_operations_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "pricing_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      staff_invites: {
        Row: {
          accepted_at: string | null
          accepted_by: string | null
          created_at: string
          email: string
          expires_at: string
          full_name: string | null
          gym_id: string
          id: string
          invited_by: string | null
          revoked_at: string | null
          revoked_by: string | null
          role: Database["public"]["Enums"]["user_role"]
          token_hash: string
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          accepted_by?: string | null
          created_at?: string
          email: string
          expires_at?: string
          full_name?: string | null
          gym_id: string
          id?: string
          invited_by?: string | null
          revoked_at?: string | null
          revoked_by?: string | null
          role: Database["public"]["Enums"]["user_role"]
          token_hash: string
        }
        Update: {
          accepted_at?: string | null
          accepted_by?: string | null
          created_at?: string
          email?: string
          expires_at?: string
          full_name?: string | null
          gym_id?: string
          id?: string
          invited_by?: string | null
          revoked_at?: string | null
          revoked_by?: string | null
          role?: Database["public"]["Enums"]["user_role"]
          token_hash?: string
        }
        Relationships: [
          {
            foreignKeyName: "staff_invites_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      support_tickets: {
        Row: {
          body: string | null
          created_at: string
          created_by: string | null
          gym_id: string | null
          id: string
          priority: string
          status: string
          subject: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          body?: string | null
          created_at?: string
          created_by?: string | null
          gym_id?: string | null
          id?: string
          priority?: string
          status?: string
          subject: string
          updated_at?: string
        }
        Update: {
          body?: string | null
          created_at?: string
          created_by?: string | null
          gym_id?: string | null
          id?: string
          priority?: string
          status?: string
          subject?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "support_tickets_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      trusted_devices: {
        Row: {
          created_at: string
          expires_at: string
          id: string
          label: string | null
          last_used_at: string | null
          token_hash: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          expires_at: string
          id?: string
          label?: string | null
          last_used_at?: string | null
          token_hash: string
          user_id: string
        }
        Update: {
          created_at?: string
          expires_at?: string
          id?: string
          label?: string | null
          last_used_at?: string | null
          token_hash?: string
          user_id?: string
        }
        Relationships: []
      }
      waiver_signatures: {
        Row: {
          gym_id: string | null
          id: string
          ip_address: string | null
          member_id: string | null
          signature: string | null
          signature_data: string | null
          signed_at: string | null
          user_agent: string | null
          waiver_id: string | null
        }
        ComputedFields: never
        Insert: {
          gym_id?: string | null
          id?: string
          ip_address?: string | null
          member_id?: string | null
          signature?: string | null
          signature_data?: string | null
          signed_at?: string | null
          user_agent?: string | null
          waiver_id?: string | null
        }
        Update: {
          gym_id?: string | null
          id?: string
          ip_address?: string | null
          member_id?: string | null
          signature?: string | null
          signature_data?: string | null
          signed_at?: string | null
          user_agent?: string | null
          waiver_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "waiver_signatures_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "waiver_signatures_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "waiver_signatures_waiver_id_fkey"
            columns: ["waiver_id"]
            isOneToOne: false
            referencedRelation: "waivers"
            referencedColumns: ["id"]
          },
        ]
      }
      waivers: {
        Row: {
          content: string
          created_at: string | null
          gym_id: string | null
          id: string
          is_active: boolean | null
          title: string
          updated_at: string | null
          version: string | null
        }
        ComputedFields: never
        Insert: {
          content: string
          created_at?: string | null
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          title: string
          updated_at?: string | null
          version?: string | null
        }
        Update: {
          content?: string
          created_at?: string | null
          gym_id?: string | null
          id?: string
          is_active?: boolean | null
          title?: string
          updated_at?: string | null
          version?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "waivers_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      webhook_events: {
        Row: {
          body_hash: string
          event_name: string | null
          received_at: string
        }
        ComputedFields: never
        Insert: {
          body_hash: string
          event_name?: string | null
          received_at?: string
        }
        Update: {
          body_hash?: string
          event_name?: string | null
          received_at?: string
        }
        Relationships: []
      }
      whatsapp_contact_gyms: {
        Row: {
          contact_id: string
          first_seen_at: string
          gym_id: string
          last_seen_at: string
        }
        ComputedFields: never
        Insert: {
          contact_id: string
          first_seen_at?: string
          gym_id: string
          last_seen_at?: string
        }
        Update: {
          contact_id?: string
          first_seen_at?: string
          gym_id?: string
          last_seen_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_contact_gyms_contact_id_fkey"
            columns: ["contact_id"]
            isOneToOne: false
            referencedRelation: "whatsapp_contacts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "whatsapp_contact_gyms_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      whatsapp_contacts: {
        Row: {
          active_gym_id: string | null
          autolink_blocked_profile_id: string | null
          blocked: boolean
          created_at: string
          display_name: string | null
          id: string
          last_inbound_at: string | null
          last_outbound_at: string | null
          opted_in: boolean
          opted_out_at: string | null
          profile_id: string | null
          state: NonNullable<Json>
          updated_at: string
          verified_at: string | null
          wa_id: string
        }
        ComputedFields: never
        Insert: {
          active_gym_id?: string | null
          autolink_blocked_profile_id?: string | null
          blocked?: boolean
          created_at?: string
          display_name?: string | null
          id?: string
          last_inbound_at?: string | null
          last_outbound_at?: string | null
          opted_in?: boolean
          opted_out_at?: string | null
          profile_id?: string | null
          state?: NonNullable<Json>
          updated_at?: string
          verified_at?: string | null
          wa_id: string
        }
        Update: {
          active_gym_id?: string | null
          autolink_blocked_profile_id?: string | null
          blocked?: boolean
          created_at?: string
          display_name?: string | null
          id?: string
          last_inbound_at?: string | null
          last_outbound_at?: string | null
          opted_in?: boolean
          opted_out_at?: string | null
          profile_id?: string | null
          state?: NonNullable<Json>
          updated_at?: string
          verified_at?: string | null
          wa_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_contacts_active_gym_id_fkey"
            columns: ["active_gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "whatsapp_contacts_autolink_blocked_profile_id_fkey"
            columns: ["autolink_blocked_profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "whatsapp_contacts_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      whatsapp_email_otps: {
        Row: {
          attempts: number
          code_hash: string
          consumed_at: string | null
          created_at: string
          email: string
          expires_at: string
          gym_id: string | null
          id: string
          purpose: string
          user_id: string | null
          wa_id: string | null
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          code_hash: string
          consumed_at?: string | null
          created_at?: string
          email: string
          expires_at: string
          gym_id?: string | null
          id?: string
          purpose?: string
          user_id?: string | null
          wa_id?: string | null
        }
        Update: {
          attempts?: number
          code_hash?: string
          consumed_at?: string | null
          created_at?: string
          email?: string
          expires_at?: string
          gym_id?: string | null
          id?: string
          purpose?: string
          user_id?: string | null
          wa_id?: string | null
        }
        Relationships: []
      }
      whatsapp_flow_sessions: {
        Row: {
          consumed_at: string | null
          created_at: string
          data: NonNullable<Json>
          expires_at: string
          flow_token: string
          gym_id: string | null
          kind: string
          wa_id: string
        }
        ComputedFields: never
        Insert: {
          consumed_at?: string | null
          created_at?: string
          data?: NonNullable<Json>
          expires_at: string
          flow_token: string
          gym_id?: string | null
          kind: string
          wa_id: string
        }
        Update: {
          consumed_at?: string | null
          created_at?: string
          data?: NonNullable<Json>
          expires_at?: string
          flow_token?: string
          gym_id?: string | null
          kind?: string
          wa_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_flow_sessions_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      whatsapp_messages: {
        Row: {
          authored_by: string | null
          body: string | null
          contact_id: string
          created_at: string
          direction: string
          error: string | null
          gym_id: string | null
          id: string
          kind: string
          payload: Json | null
          status: string | null
          wa_message_id: string | null
        }
        ComputedFields: never
        Insert: {
          authored_by?: string | null
          body?: string | null
          contact_id: string
          created_at?: string
          direction: string
          error?: string | null
          gym_id?: string | null
          id?: string
          kind?: string
          payload?: Json | null
          status?: string | null
          wa_message_id?: string | null
        }
        Update: {
          authored_by?: string | null
          body?: string | null
          contact_id?: string
          created_at?: string
          direction?: string
          error?: string | null
          gym_id?: string | null
          id?: string
          kind?: string
          payload?: Json | null
          status?: string | null
          wa_message_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_messages_contact_id_fkey"
            columns: ["contact_id"]
            isOneToOne: false
            referencedRelation: "whatsapp_contacts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "whatsapp_messages_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
      whatsapp_payment_intents: {
        Row: {
          amount_kobo: number
          authorization_url: string | null
          completed_at: string | null
          contact_id: string
          created_at: string
          gym_id: string
          id: string
          member_id: string
          plan_id: string | null
          reference: string
          status: string
          with_trainer: boolean
        }
        ComputedFields: never
        Insert: {
          amount_kobo: number
          authorization_url?: string | null
          completed_at?: string | null
          contact_id: string
          created_at?: string
          gym_id: string
          id?: string
          member_id: string
          plan_id?: string | null
          reference: string
          status?: string
          with_trainer?: boolean
        }
        Update: {
          amount_kobo?: number
          authorization_url?: string | null
          completed_at?: string | null
          contact_id?: string
          created_at?: string
          gym_id?: string
          id?: string
          member_id?: string
          plan_id?: string | null
          reference?: string
          status?: string
          with_trainer?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_payment_intents_contact_id_fkey"
            columns: ["contact_id"]
            isOneToOne: false
            referencedRelation: "whatsapp_contacts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "whatsapp_payment_intents_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      pricing_plans: {
        Row: {
          created_at: string | null
          currency: string | null
          description: string | null
          duration_months: number | null
          features: Json | null
          gym_id: string | null
          id: string | null
          is_active: boolean | null
          name: string | null
          price: number | null
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          currency?: string | null
          description?: string | null
          duration_months?: number | null
          features?: Json | null
          gym_id?: string | null
          id?: string | null
          is_active?: boolean | null
          name?: string | null
          price?: number | null
          updated_at?: string | null
        }
        Update: {
          created_at?: string | null
          currency?: string | null
          description?: string | null
          duration_months?: number | null
          features?: Json | null
          gym_id?: string | null
          id?: string | null
          is_active?: boolean | null
          name?: string | null
          price?: number | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "membership_plans_gym_id_fkey"
            columns: ["gym_id"]
            isOneToOne: false
            referencedRelation: "gyms"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      accept_staff_invite: { Args: { p_token: string }; Returns: Json }
      apply_payment_refund: {
        Args: {
          p_amount_kobo: number
          p_currency: string
          p_event_key: string
          p_event_name: string
          p_full_dispute: boolean
          p_reference: string
        }
        Returns: Json
      }
      apply_paystack_refund: {
        Args: {
          p_amount_kobo: number
          p_currency: string
          p_event_key: string
          p_event_name: string
          p_full_dispute: boolean
          p_reference: string
        }
        Returns: Json
      }
      auth_user_id_for_email: { Args: { p_email: string }; Returns: string }
      can_see_profile: { Args: { target_user_id: string }; Returns: boolean }
      claim_due_gym_backup_jobs: {
        Args: { p_limit: number; p_lock_token: string }
        Returns: {
          attempts: number
          backup_email: boolean
          backup_frequency: string
          due_at: string
          gym_id: string
          gym_name: string
          gym_status: string
        }[]
      }
      claim_payment_webhook_jobs: {
        Args: { p_body_hash?: string; p_limit: number; p_lock_token: string }
        Returns: {
          attempts: number
          body_hash: string
          completed_at: string | null
          event_name: string
          last_error: string | null
          lock_token: string | null
          locked_at: string | null
          next_attempt_at: string
          payload_ciphertext: string
          received_at: string
          reference: string | null
          source: string
          status: string
          updated_at: string
          verification_method: string
          verified_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "payment_webhook_jobs"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      consume_whatsapp_email_otp: {
        Args: {
          p_code_hash: string
          p_email: string
          p_max_attempts?: number
          p_wa_id: string
        }
        Returns: {
          attempts_remaining: number
          gym_id: string
          otp_id: string
          status: string
          user_id: string
        }[]
      }
      enqueue_due_gym_backup_jobs: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      expire_subscriptions: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      extend_member_sub: {
        Args: {
          p_days: number
          p_id: string
          p_months: number
          p_plan_id?: string
          p_trainer_addon?: boolean
        }
        Returns: string
      }
      finish_member_auto_renewal_initialization: {
        Args: {
          p_definite_failure: boolean
          p_error: string
          p_reference: string
          p_url: string
        }
        Returns: boolean
      }
      gen_member_code: { Args: Record<PropertyKey, never>; Returns: string }
      get_current_gym_id: { Args: Record<PropertyKey, never>; Returns: string }
      get_my_profile_id: { Args: Record<PropertyKey, never>; Returns: string }
      get_user_gyms: { Args: Record<PropertyKey, never>; Returns: string[] }
      grant_privileged_session_verification: {
        Args: {
          p_method: string
          p_session_id: string
          p_trusted_device_id?: string
          p_user_id: string
        }
        Returns: string
      }
      gym_billing_status: {
        Args: { p_gym_ids: string[] }
        Returns: {
          id: string
          subscription_billing_cycle: string
          subscription_current_period_end: string
          subscription_status: string
          trial_ends_at: string
        }[]
      }
      gym_hourly_traffic: {
        Args: { p_days?: number; p_gym: string }
        Returns: {
          hour_of_day: number
          visits: number
        }[]
      }
      gym_id_from_waiver: { Args: { _waiver_id: string }; Returns: string }
      gym_live_occupancy: { Args: { p_gym: string }; Returns: number }
      gym_member_roster: {
        Args: {
          p_filter?: string
          p_gym_id: string
          p_limit?: number
          p_offset?: number
          p_search?: string
        }
        Returns: Json
      }
      gym_payment_methods: { Args: { p_gym: string }; Returns: string[] }
      gym_private_settings: {
        Args: { p_gym_ids: string[] }
        Returns: {
          account_name: string
          account_number: string
          bank_code: string
          bank_name: string
          cac_certificate_path: string
          cac_number: string
          id: string
          payout_name_match_override: boolean
          paystack_customer_code: string
          paystack_subaccount_code: string
          paystack_subscription_code: string
          paystack_sync_checked_at: string
          paystack_sync_error: string
          platform_commission_fixed_amount: number
          platform_commission_mode: string
          platform_commission_pct: number
        }[]
      }
      gym_reporting_summary: { Args: { p_gym_id: string }; Returns: Json }
      is_gym_member: { Args: { _gym_id: string }; Returns: boolean }
      is_gym_owner: { Args: { _gym_id: string }; Returns: boolean }
      match_member_trainer: {
        Args: { p_gym_id: string; p_instructor_id?: string; p_member_id: string }
        Returns: Json
      }
      member_trainer_time: {
        Args: { p_gym_id: string; p_member_id?: string }
        Returns: {
          ends_on: string
          matched_until: string
          member_id: string
          starts_on: string
          trainer_id: string
          trainer_name: string
        }[]
      }
      plan_after_trial: { Args: { p_gym_id: string }; Returns: string }
      platform_commission_by_gym: {
        Args: { p_from?: string; p_to?: string }
        Returns: {
          commission_fixed_amount: number
          commission_mode: string
          commission_payments: number
          commission_pct: number
          commission_total: number
          flat_payments: number
          flat_total: number
          gym_id: string
          gym_name: string
          held_payments: number
          held_total: number
          percentage_payments: number
          percentage_total: number
          unclassified_payments: number
          unclassified_total: number
          unrecorded_payments: number
        }[]
      }
      platform_commission_summary: {
        Args: { p_from?: string; p_limit?: number; p_to?: string }
        Returns: Json
      }
      platform_gym_member_counts: {
        Args: { p_gym_ids: string[] }
        Returns: {
          gym_id: string
          member_count: number
        }[]
      }
      platform_gym_summary: { Args: Record<PropertyKey, never>; Returns: Json }
      platform_revenue_summary: { Args: { p_months?: number }; Returns: Json }
      privileged_session_verified: {
        Args: Record<PropertyKey, never>
        Returns: boolean
      }
      prune_privileged_session_verifications: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      rate_limit_hit: {
        Args: { p_key: string; p_max: number; p_window_seconds: number }
        Returns: boolean
      }
      record_operational_incident: {
        Args: {
          p_context?: Json
          p_dedupe_key: string
          p_error: string
          p_kind: string
          p_reference: string
        }
        Returns: string
      }
      record_staff_payment: {
        Args: {
          p_amount_kobo: number
          p_extend: boolean
          p_gym_id: string
          p_member_id: string
          p_method: string
          p_operation_id: string
          p_plan_id: string
          p_reason: string
          p_receipt: string
          p_trainer?: boolean
        }
        Returns: Json
      }
      replace_business_hours: {
        Args: { p_gym: string; p_rows: Json }
        Returns: undefined
      }
      requeue_payment_webhook_job: {
        Args: { p_body_hash: string }
        Returns: boolean
      }
      reserve_member_auto_renewal: {
        Args: {
          p_amount_kobo: number
          p_days: number
          p_gym_id: string
          p_member_id: string
          p_months: number
          p_plan_code: string
          p_plan_id: string
          p_reference: string
          p_trainer: boolean
        }
        Returns: Json
      }
      resume_member_freeze: {
        Args: { p_gym_id: string; p_subscription_id: string }
        Returns: Json
      }
      review_account_deletion_request: {
        Args: {
          p_actor_id: string
          p_completion_reference?: string
          p_confirmation_sent?: boolean
          p_erasure_completed?: boolean
          p_expected_status: string
          p_request_id: string
          p_retention_summary?: string
          p_status: string
        }
        Returns: boolean
      }
      revoke_privileged_session_verification: {
        Args: { p_session_id: string; p_user_id: string }
        Returns: undefined
      }
      revoke_user_privileged_sessions: {
        Args: { p_user_id: string }
        Returns: undefined
      }
      set_profile_health_note: {
        Args: {
          p_gym_id: string
          p_member_id: string
          p_notes: string
          p_reason?: string
        }
        Returns: undefined
      }
      settle_member_charge: {
        Args: {
          p_amount_kobo: number
          p_commission: Json
          p_currency: string
          p_days: number
          p_gym_id: string
          p_member_id: string
          p_method: string
          p_months: number
          p_plan_id: string
          p_reference: string
          p_subscription_id?: string
          p_trainer_addon: boolean
        }
        Returns: Json
      }
      settle_platform_charge: {
        Args: {
          p_amount_kobo: number
          p_billing_cycle: string
          p_currency: string
          p_customer_code?: string
          p_gym_id: string
          p_paid_at: string
          p_plan: string
          p_reference: string
          p_subscription_code?: string
        }
        Returns: Json
      }
      start_due_member_freezes: { Args: never; Returns: number }
      sync_trial_plans: { Args: never; Returns: number }
      use_payout_account: {
        Args: { p_account_id?: string; p_gym_id: string; p_remove_id?: string }
        Returns: undefined
      }
      verify_staff_email_challenge: {
        Args: { p_challenge_id: string; p_expected_hash: string }
        Returns: {
          accepted: boolean
          attempts: number
          email: string
          reason: string
          user_id: string
        }[]
      }
    }
    Enums: {
      equipment_condition:
        | "excellent"
        | "good"
        | "fair"
        | "needs_repair"
        | "out_of_service"
      expense_category:
        | "utilities"
        | "maintenance"
        | "supplies"
        | "salaries"
        | "rent"
        | "marketing"
        | "equipment"
        | "other"
      gym_status: "active" | "suspended" | "terminated" | "trial"
      notification_channel: "email" | "whatsapp" | "sms"
      notification_event:
        | "welcome"
        | "payment_receipt"
        | "expiry_reminder_7"
        | "expiry_reminder_3"
        | "expiry_reminder_1"
        | "membership_expired"
        | "auto_renewal_success"
        | "auto_renewal_failed"
        | "pause_approved"
        | "login_credentials"
        | "check_in_confirmation"
      payment_method: "card" | "bank_transfer" | "cash" | "auto_debit"
      payment_status: "successful" | "failed" | "pending" | "refunded"
      salary_frequency: "monthly" | "weekly" | "biweekly"
      subscription_status:
        | "active"
        | "paused"
        | "pause_requested"
        | "expired"
        | "cancelled"
      user_role:
        | "platform_admin"
        | "gym_owner"
        | "manager"
        | "front_desk"
        | "accountant"
        | "instructor"
        | "member"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      equipment_condition: [
        "excellent",
        "good",
        "fair",
        "needs_repair",
        "out_of_service",
      ],
      expense_category: [
        "utilities",
        "maintenance",
        "supplies",
        "salaries",
        "rent",
        "marketing",
        "equipment",
        "other",
      ],
      gym_status: ["active", "suspended", "terminated", "trial"],
      notification_channel: ["email", "whatsapp", "sms"],
      notification_event: [
        "welcome",
        "payment_receipt",
        "expiry_reminder_7",
        "expiry_reminder_3",
        "expiry_reminder_1",
        "membership_expired",
        "auto_renewal_success",
        "auto_renewal_failed",
        "pause_approved",
        "login_credentials",
        "check_in_confirmation",
      ],
      payment_method: ["card", "bank_transfer", "cash", "auto_debit"],
      payment_status: ["successful", "failed", "pending", "refunded"],
      salary_frequency: ["monthly", "weekly", "biweekly"],
      subscription_status: [
        "active",
        "paused",
        "pause_requested",
        "expired",
        "cancelled",
      ],
      user_role: [
        "platform_admin",
        "gym_owner",
        "manager",
        "front_desk",
        "accountant",
        "instructor",
        "member",
      ],
    },
  },
} as const

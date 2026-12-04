import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateConversationDto {
  @ApiProperty({
    example: 'Inquiry regarding refund policy and order delivery',
    description: 'Initial topic or first question for the conversation',
    required: false,
  })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: 'Initial message cannot exceed 4000 characters' })
  initialMessage?: string;
}
